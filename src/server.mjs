#!/usr/bin/env node
import {markOrdinaryWatch,activeOrdinaryWatch,describeOrdinaryWatch} from './ordinary-gemini-watch-view.mjs'
// Raya Core 主服务（独立原生核心，监听 127.0.0.1:8790，状态外置 ~/.config/raya/data/）
import http from 'node:http'
import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, readdirSync, statSync, lstatSync, realpathSync, openSync, readSync, closeSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  createInitialSessionState,
  reduceSessionEvent,
  computeCommandAdmission,
  capabilitiesFor,
  ADMISSION,
} from './state-machine.mjs'
import { validateApprovalDecision, validateQueueItem, SECURITY_CONTRACT } from './trust-and-queue.mjs'
import { RayaStore, a03RequestId, readA03Intent, commitA03Intent, a03IntentResult } from './store.mjs'
import { WorkspaceRegistry } from './workspace-registry.mjs'
import { AdapterRuntime, killProcessGroup } from './adapter-runtime.mjs'
import { isRiskyToolCall } from './acp-client.mjs'
import { ChannelGateway } from './channel-gateway.mjs'
import { FeishuWsChannel } from './channels/feishu-ws.mjs'
import { WorkspaceWatcher } from './workspace-watcher.mjs'
import { writeWikiProposal } from './wiki-proposer.mjs'
import { buildWikiGraph } from './wiki-graph.mjs'
import { HomeSteward } from './home-steward.mjs'
import { RayaScheduler } from './scheduler.mjs'
import { SessionImporter } from './session-importer.mjs'
import { RayaBrain } from './raya-brain.mjs'
import { PipelineRunner } from './pipeline-runner.mjs'
import { OrchestrationEngine, OrchestrationError } from './orchestration-engine.mjs'
import { OntoThinkBridge } from './ontothink-bridge.mjs'
import { ControlTower } from './control-tower.mjs'
import { buildIslandState, readLocalCodexQuota } from './island-state.mjs'
import { buildProjectHeatmap } from './project-heatmap.mjs'

const CODEX_QUOTA_CACHE_TTL_MS = 30_000
let codexQuotaCache = { expiresAt: 0, value: null }

function getCachedLocalCodexQuota() {
  if (process.env.RAYA_DISABLE_HOME_QUOTA_SCAN === '1') return null
  const now = Date.now()
  if (now < codexQuotaCache.expiresAt) return codexQuotaCache.value
  const value = readLocalCodexQuota({ nowMs: now })
  codexQuotaCache = { expiresAt: now + CODEX_QUOTA_CACHE_TTL_MS, value }
  return value
}
import { captureLedger, verifiedLedgerInsert } from './dispatch-ledger.mjs'
import { makeRayaDshReviewLauncher } from './raya-dsh-review-launcher.mjs'
import { LocalReceiptV2 } from './local-receipt-v2.mjs'
import { VerifiedReceiptFlowJournal } from './receipt-flow-journal.mjs'
import { ORDINARY_TECHNICAL_UI } from './receipt-flow.mjs'
import { takeDirectorySnapshot, diffSnapshots } from './fs-guard.mjs'
import { protectManagedGeminiOnRestart } from './receipt-native-lifecycle.mjs'
import { loadLocalDotTechnicalPilot } from './dot-local-pilot-bootstrap.mjs'
import { makeRegistrationGate } from './ordinary-watch-registration.mjs'
import { loadOrdinaryTechnicalBootstrap } from './ordinary-technical-bootstrap.mjs'
import { delegateReadAuthority } from './delegated-receipt-read.mjs'
import { loadReceiptOwnerActions } from './receipt-owner-actions.mjs'
import { getGeminiManifestRunId as receiptFlowRunForManifest, exactRayaGeminiBrief, readGeminiCaseEvidence, sealStoppedJson, exactProviderPidForRecordedDelivery, allowedBoundGeminiProtocolFiles } from './receipt-native-flow-evidence.mjs'

import {freshIntent,claimFresh,checkFreshRequest,issuerDir} from './gemini-fresh-once.mjs'
import { TaskGraph } from './task-graph.mjs'
import { jumpToNativeAgent } from './native-jumper.mjs'
import { GeminiManualWatcher } from './gemini-manual-watcher.mjs'
import { runChannelPreflight } from './gemini-preflight.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function loadOrCreateApiToken(dataDir, overrideToken) {
  if (overrideToken) return String(overrideToken)
  if (process.env.RAYA_API_TOKEN) return String(process.env.RAYA_API_TOKEN)
  const tokenFile = path.join(path.dirname(dataDir), 'api-token')
  try {
    if (existsSync(tokenFile)) {
      const existing = readFileSync(tokenFile, 'utf8').trim()
      if (existing.length >= 16) return existing
    }
    mkdirSync(path.dirname(tokenFile), { recursive: true })
    const token = crypto.randomBytes(24).toString('hex')
    writeFileSync(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tokenFile, 0o600) } catch { /* ignore */ }
    return token
  } catch {
    return crypto.randomBytes(24).toString('hex')
  }
}

const TREE_IGNORE = new Set(['node_modules', '.git', '.DS_Store', '.playwright-mcp', '.gemini-task', '.vscode', '.idea'])
const PREVIEW_TEXT_EXT = new Set(['.md', '.txt', '.json', '.mjs', '.js', '.html', '.yml', '.yaml'])
const PREVIEW_MAX_BYTES = 8 * 1024

function isPathInside(root, target) {
  const r = path.resolve(root)
  const t = path.resolve(target)
  return t === r || t.startsWith(r + path.sep)
}

function resolveWithin(root, relPath) {
  const base = path.resolve(root)
  const target = path.resolve(base, String(relPath || ''))
  return isPathInside(base, target) ? target : null
}

function safeLstat(full) {
  try {
    const st = lstatSync(full)
    return { isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

function listDirSafe(dir, maxEntries = 80) {
  const out = []
  try {
    for (const name of readdirSync(dir)) {
      if (TREE_IGNORE.has(name)) continue
      const full = path.join(dir, name)
      const st = safeLstat(full)
      if (!st) continue
      out.push({ name, isDir: st.isDir, isSymlink: st.isSymlink, size: st.size, mtimeMs: st.mtimeMs })
      if (out.length >= maxEntries) break
    }
  } catch { /* unreadable dir -> empty */ }
  return out
}

// 安全浅层目录树（最多 2 层，不跟随符号链接）：供三栏前端文件面板只读展示
function buildWorkspaceTree(root) {
  const toNode = (e, withChildren) => {
    const node = { name: e.name, type: e.isDir ? 'dir' : 'file', size: e.size, mtimeMs: e.mtimeMs }
    if (e.isSymlink) node.symlink = true
    if (withChildren && e.isDir && !e.isSymlink) {
      node.children = listDirSafe(path.join(root, e.name)).map((c) => ({
        name: c.name,
        type: c.isDir ? 'dir' : 'file',
        size: c.size,
        mtimeMs: c.mtimeMs,
        ...(c.isSymlink ? { symlink: true } : {}),
      }))
    }
    return node
  }
  return listDirSafe(root).map((e) => toNode(e, true))
}

function workspaceFilePreview(root, relPath) {
  const target = resolveWithin(root, relPath)
  if (!target) return { status: 400, body: { ok: false, code: 'path_escape', error: '路径不可逃逸工作区' } }
  let st
  try {
    st = statSync(target)
  } catch {
    return { status: 404, body: { ok: false, code: 'not_found', error: '文件不存在' } }
  }
  if (!st.isFile()) return { status: 400, body: { ok: false, code: 'not_a_file', error: '不是文件' } }
  try {
    // 注意：macOS /var -> /private/var，需把 root 也 realpath 后再比较
    if (!isPathInside(realpathSync(path.resolve(root)), realpathSync(target))) {
      return { status: 400, body: { ok: false, code: 'path_escape', error: '符号链接指向工作区外' } }
    }
  } catch {
    return { status: 404, body: { ok: false, code: 'not_found', error: '文件不可读' } }
  }
  const ext = path.extname(target).toLowerCase()
  const meta = {
    path: String(relPath),
    name: path.basename(target),
    size: st.size,
    ext: ext || '(none)',
    mtimeMs: st.mtimeMs,
  }
  if (!PREVIEW_TEXT_EXT.has(ext)) {
    return {
      status: 200,
      body: { ok: true, ...meta, binary: true, preview: null, notice: '二进制或不支持的扩展名，仅返回元信息' },
    }
  }
  const readLen = Math.min(st.size, PREVIEW_MAX_BYTES)
  const buf = Buffer.alloc(readLen)
  let fd
  try {
    fd = openSync(target, 'r')
    if (readLen > 0) readSync(fd, buf, 0, readLen, 0)
  } catch (err) {
    return { status: 200, body: { ok: true, ...meta, binary: false, preview: null, notice: `读取失败：${err.message}` } }
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
  }
  return {
    status: 200,
    body: {
      ok: true,
      ...meta,
      binary: false,
      preview: buf.toString('utf8'),
      truncated: st.size > PREVIEW_MAX_BYTES,
      ...(st.size > PREVIEW_MAX_BYTES ? { notice: `文件 ${st.size} 字节，仅返回前 8KB` } : {}),
    },
  }
}

function readWorkbuddyModelList() {
  try {
    const arr = JSON.parse(readFileSync(path.join(os.homedir(), '.workbuddy', 'models.json'), 'utf8'))
    if (!Array.isArray(arr)) return null
    const models = arr
      .map((m) => ({ id: String(m?.id || ''), name: String(m?.name || m?.id || '') }))
      .filter((m) => m.id)
    return models.length ? models : null
  } catch { return null }
}

function readDshModelList() {
  try {
    const text = readFileSync(path.join(os.homedir(), '.dsh', 'profiles', 'acp', 'cordis.patch.yml'), 'utf8')
    const models = []
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*-\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/.exec(line)
      if (m && !models.includes(m[1])) models.push(m[1])
    }
    const provider = /^\s*provider:\s*([^\s]+)/m.exec(text)?.[1] || null
    const model = /^\s*model:\s*([^\s]+)/m.exec(text)?.[1] || null
    return models.length ? { models, defaultProvider: provider, defaultModel: model } : null
  } catch { return null }
}

// 主力席位模型清单：只读本机已知配置，绝不外呼网络 / 不阻塞；失败优雅降级到默认值
function collectAgentModels() {
  const wb = readWorkbuddyModelList()
  const dsh = readDshModelList()
  const seats = [
    {
      id: 'Antigravity',
      name: 'Antigravity（反重力）',
      models: ['gemini-4-hydrogen-low', 'gemini-4-carbon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'],
      defaultModel: 'gemini-4-hydrogen-low',
      source: 'agy-models',
    },
    {
      id: 'DSH',
      name: 'DeepSeek Harness',
      models: Array.from(
        new Set([
          'workbuddy/deepseek-v4.1-flash',
          'workbuddy-global/deepseek-v4.1-flash',
          'workbuddy/hy4flash-free',
          'workbuddy-global/hy4flash-free',
          'workbuddy/hy4flash',
          'workbuddy-global/hy4flash',
          ...(dsh?.models?.length ? dsh.models : ['deepseek-v4.1-flash-1017', 'claude-sonnet-5', 'gemini-4-neon']),
        ]),
      ),
      defaultModel: 'workbuddy/deepseek-v4.1-flash',
      defaultProvider: 'workbuddy',
      source: dsh ? 'dsh-acp-profile' : 'reasonable-default',
    },
    {
      id: 'WorkBuddy',
      name: 'WorkBuddy',
      models: Array.from(
        new Set([
          'hy4flash-free',
          'hy4flash',
          ...(wb?.length ? wb.map((m) => m.name || m.id) : ['glm-5.3', 'deepseek-v4.1-flash', 'grok-4.7', 'gpt-6-astra']),
        ]),
      ),
      defaultModel: 'hy4flash-free',
      source: wb ? 'workbuddy-models-json' : 'reasonable-default',
      poolHint: '默认优先走 DSH 0 端口模型池中的免费混元 4 Flash（workbuddy/hy4flash-free），备选低倍率 hy4flash',
    },
    {
      id: 'Codex',
      name: 'Codex（OpenAI）',
      models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5', 'gpt-5.6-terra'],
      defaultModel: 'gpt-6-astra',
      source: 'reasonable-default',
    },
  ]
  return { ok: true, at: new Date().toISOString(), seats }
}

// 跨 Agent 子会话首轮衔接提示词拼装（纯函数）：融合派单 preamble + 上游父会话近期对话摘要 + OntoThink 项目上下文包
export function composeChildHandoffPrompt({ contextPack = null, recentParentMessages = [], preamble = '', spec = '' } = {}) {
  const sections = []
  const cleanPreamble = String(preamble || '').trim()
  const cleanSpec = String(spec || '').trim()
  if (cleanPreamble) {
    sections.push(cleanPreamble)
  } else if (cleanSpec) {
    sections.push(`## 本次任务说明\n${cleanSpec}`)
  }

  const parentLines = (Array.isArray(recentParentMessages) ? recentParentMessages : [])
    .filter((m) => m && String(m.content || '').trim())
    .slice(-4)
    .map((m) => {
      const who = String(m.who || m.role || '对话').trim()
      const text = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 300)
      return `- [${who}] ${text}`
    })
  if (parentLines.length > 0) {
    sections.push(`## 上游对话摘要（父会话近期消息）\n${parentLines.join('\n')}`)
  }

  const packMarkdown = typeof contextPack === 'string'
    ? contextPack.trim()
    : String(contextPack?.markdown || '').trim()
  if (packMarkdown) {
    sections.push(`## 项目与知识上下文（OntoThink）\n${packMarkdown}`)
  }

  if (cleanPreamble && cleanSpec && !cleanPreamble.includes(cleanSpec.slice(0, 60))) {
    sections.push(`## 完整任务要求\n${cleanSpec}`)
  }

  return sections.join('\n\n')
}

export function createRayaServer({
  port = Number(process.env.RAYA_PORT || process.env.WOAGENT_PORT || 8790),
  host = process.env.RAYA_HOST || process.env.WOAGENT_HOST || '127.0.0.1',
  dataDir = process.env.RAYA_DATA_DIR || path.join(os.homedir(), '.config', 'raya', 'data'),
  docsRoot,
  activeMatterRoot,
  apiToken: customApiToken,
  turnTimeoutMs,
  agentRegistry,
  runtime: customRuntime = null,
  wbDesktopProbe,
  t3Bridge,
  feishuChannel: customFeishuChannel,
  importerPaths,
  rayaBrain: customRayaBrain,
  disableBrainLocalCli = false,
  proposalsDir,
  wikiBaseDir,
  wikiRoot,
  externalBridgeInboxPath,
  calendarCachePath,
  enableWatcher = true,
  disableWatchers = false,
  controlTowerGeminiTasksDir,
  controlTowerStateFilePath,
  controlTowerAntigravityBrainDirs,
  controlTowerPersistArchivedFn = null,
  receiptFlowAuthority = null,
  localReceiptEnabled = true,
  localReceiptReviewer = 'DSH', // product routing only; old assignments retain their recorded reviewer
  launchLocalReceiptReview = null, // first-party in-process adapter, never supplied by HTTP
  receiptOwnerActionAuthorizer = null,
  enableDispatchPreflight = false, // restrict desktop probes to the main service, not embedded test instances
  makeOrdinaryWatchGate = null, // exact dispatch authorization only; never supplied by HTTP
  delegatedRead = null, // scoped post-closeout acknowledgement only
  geminiSupervisionConfigPath = undefined,
  freshWindowConfigDir=issuerDir(),
  jumpExecFn = null,
  seedDemo = false,
  autoImportOnStart = false,
  disableOrchAutoWake = false,
} = {}) {
  const store = new RayaStore(dataDir)
  const owGate=typeof makeOrdinaryWatchGate==='function'?makeOrdinaryWatchGate(store.db):null
  const registry = new WorkspaceRegistry({ docsRoot, activeMatterRoot })
  const ontothinkBridge = new OntoThinkBridge({
    dataDir,
    registry,
    wikiRoot: wikiRoot || (wikiBaseDir ? path.join(wikiBaseDir, 'wiki') : undefined),
  })
  const runtime = customRuntime || new AdapterRuntime({ registry, agentRegistry, turnTimeoutMs, wbDesktopProbe, t3Bridge, geminiSupervisionConfigPath })
  const apiToken = loadOrCreateApiToken(dataDir, customApiToken)
  const sseClients = new Set()
  const pendingPermissionWaiters = new Map() // approvalId -> { resolve, sessionId }
  const ensureFreshTable=()=>store.db.exec(`CREATE TABLE IF NOT EXISTS native_fresh_trial_receipts(
    runId TEXT NOT NULL, phase TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(runId,phase))`)
  const freshTrial=({runId,taskId,sessionId,nativeSid}={})=>{
    if(!runId&&!taskId&&!sessionId&&!nativeSid)return null
    if(runId&&!/^ctrun-fresh-[a-f0-9]{36}$/.test(runId))return null
    if(!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_fresh_trial_receipts'").get())return null
    if(nativeSid)return store.db.prepare("SELECT runId FROM native_fresh_trial_receipts WHERE phase='native_acknowledged' AND json_extract(body,'$.nativeSid')=?").get(nativeSid)||null
    const col=runId?'r.id':taskId?'r.task_id':'r.session_ref'
    return store.db.prepare("SELECT r.id AS runId,r.session_ref AS sessionId FROM native_fresh_trial_receipts p JOIN ct_runs r ON r.id=p.runId WHERE p.phase='registered' AND "+col+"=?").get(runId||taskId||sessionId)||null
  }
  const recordFresh=(c,e)=>{
    if(c.runId!==e.runId||c.taskId!==e.taskId||!['native_acknowledged','native_delivered'].includes(e.phase))throw Error('wrong fresh receipt')
    if(e.phase==='native_delivered'){const a=store.db.prepare("SELECT body FROM native_fresh_trial_receipts WHERE runId=? AND phase='native_acknowledged'").get(c.runId);
      if(!a)throw Error('no native ack');const v=JSON.parse(a.body);if(v.nativeSid!==e.nativeSid||v.nativeReceiptId!==e.nativeReceiptId)throw Error('wrong native ack')}
    store.db.prepare('INSERT INTO native_fresh_trial_receipts(runId,phase,body) VALUES(?,?,?)').run(c.runId,e.phase,JSON.stringify(e))
    broadcast('controlTower.updated',{reason:e.phase,workspaceId:'02',sessionId:c.sessionId,runId:c.runId,taskId:c.taskId,agent:'Gemini',at:e.at})
  }
  const controlTowerTurnBindings = new Map() // sessionId -> { runId, taskId, workspaceId, agent, settled }
  let gateway = null
  let pipelineRunner = null
  let homeSteward = null
  let taskGraph = null

  // Only explicitly pre-authorized one-shot correction text may execute.
  // No reviewer text, titles or model output become commands.
  let closing=false
  store.db.exec(`CREATE TABLE IF NOT EXISTS ct_plan_rework_once(
    run TEXT PRIMARY KEY, prompt TEXT NOT NULL, expires INTEGER NOT NULL, outcome TEXT)`)
  store.db.exec(`CREATE TABLE IF NOT EXISTS ct_unsent_wait(
    run TEXT NOT NULL, dispatch TEXT NOT NULL, ordinal INTEGER NOT NULL, due INTEGER NOT NULL,
    delay INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run,ordinal))`)
  const planInFlight=new Set()
  async function runPlanCorrection(run){
    if(closing||!server.listening||planInFlight.has(run)||!localReceipts||!launchLocalReceiptReview)return
    const policy=store.db.prepare('SELECT * FROM ct_plan_rework_once WHERE run=? AND outcome IS NULL AND expires>?').get(run,Date.now())
    if(!policy)return
    const a=localReceipts.attempt(run)
    if(!a||a.root!==run||a.worker!=='Gemini'||a.workspace!=='02'||a.auto_review!==1||
       controlTower.archivedIds.has(run)||!localReceipts.current(a))return
    const facts=localReceipts.facts(run), verdict=facts.at(-1)
    if(verdict?.phase!=='review_returned'||verdict.actor!=='DSH'||
       !localReceipts.returnFor(run,verdict.eventId)?.nativeSid)return
    const delivery=facts.find(f=>f.phase==='delivered_pending_review')
    if(!delivery||!localReceipts.deliveryCurrent(a,delivery)||delivery.outputVersion!==verdict.outputVersion||
       localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,activePid:delivery.verifiedProviderPid,
         mode:'delivery',maxObservationAgeMs:Infinity})?.outputVersion!==verdict.outputVersion)return
    const addr=server.address()
    if(!addr||!['127.0.0.1','::1'].includes(addr.address))return
    const origin='http://'+(addr.address==='::1'?'[::1]':'127.0.0.1')+':'+addr.port
    const plan=store.db.prepare('SELECT title FROM ct_tasks WHERE id=? AND current_run_id=? AND status=?').get(a.task,run,'delivered')
    if(!plan)return
    planInFlight.add(run)
    try{
      const response=await fetch(origin+'/api/v6/control-tower/dispatch',{method:'POST',redirect:'error',
        signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',Origin:origin,Authorization:'Bearer '+apiToken},
        body:JSON.stringify({agent:'Gemini',workspaceId:a.workspace,title:('返工 · '+plan.title).slice(0,80),
          prompt:policy.prompt,writeScope:'read-only',openNative:false,requestId:'rework-'+verdict.eventId,
          parentRunId:run,reworkOfEventId:verdict.eventId})})
      const reply=await response.json()
      if(!closing)store.db.prepare('UPDATE ct_plan_rework_once SET outcome=? WHERE run=?').run(response.ok&&reply.runId?'sent':'refused',run)
    }finally{planInFlight.delete(run)}
  }
  const schedulePlanCorrection=run=>runPlanCorrection(run).catch(()=>{/* durable idempotency key, recheck on next start */})
  const startReceiptReview=(a,fact,witness,retryAssignmentId=null,replaceUnknown=false)=>{
    const launch=launchLocalReceiptReview
    if(typeof launch!=='function'||!fact||!witness?.artifact||witness.artifact.length>128*1024||a.auto_review!==1)return null
    const review=localReceipts.assign(a,{reviewer:localReceiptReviewer,delivery:fact,retryAssignmentId,replaceUnknown})
    if(!review)return null
    Promise.resolve().then(()=>launch({binding:review.binding,artifact:witness.artifact,criteria:a.criteria,
      onStarted:review.started,onFailure:review.failure,
      onResult:data=>review.conclude({...data,currentArtifactSha256:localReceiptGeminiEvidence(a,
        {stateDir:effectiveGeminiTasksDir,activePid:fact.verifiedProviderPid??witness.verifiedProviderPid,
          mode:'delivery',maxObservationAgeMs:Infinity})?.artifactSha256}),
    })).then(()=>{review.abort();schedulePlanCorrection(a.run)},()=>{review.failure({stage:'unknown',disposition:'unknown'});review.abort()})
    return review.binding.assignmentId
  }

  const settleControlTowerTurn = (sessionId, { type = 'delivered', summary = '', artifacts = [], activePid = null, endMarker = '', readOnlyBreach = false, guardId = null } = {}) => {
    const binding = controlTowerTurnBindings.get(sessionId)
    if (!binding || binding.settled || !taskGraph) return null
    binding.settled = true
    controlTowerTurnBindings.delete(sessionId)
    const evType = type === 'delivered' || type === 'failed' || type === 'cancelled' ? type : 'delivered'
    try {
      const res = taskGraph.recordEvent({
        runId: binding.runId,
        taskId: binding.taskId,
        type: evType,
        summary: String(summary || '').slice(0, 260),
        ...(evType === 'cancelled' && endMarker === 'raya-service-close' ? {decision:endMarker} : {}),
        artifacts: Array.isArray(artifacts) ? artifacts.map(String).filter(Boolean) : [],
        source: 'control-tower-lifecycle',
      })
      // This hook observes the original provider terminal callback. The managed
      // flow still demands a bound native receipt and DONE artifact (not exit 0).
      if (res.ok && !res.staleRunIgnored && !res.deduplicated && binding.agent === 'Gemini' &&
          receiptFlowJournal.tracks(binding.runId,binding.taskId)) {
        receiptFlowJournal.observeLocalGemini({
          type:evType==='delivered'?'done':evType==='cancelled'?'interrupted':'failed', runId:binding.runId,activePid,
          eventId:res.eventId, workspacePath:registry.getWorkspaceContext(binding.workspaceId)?.path,
          stateDir:effectiveGeminiTasksDir, reason:summary,
        })
      }
      if(res.ok&&!res.staleRunIgnored&&!res.deduplicated&&localReceipts?.attempt(binding.runId)){
        try {
          const a=localReceipts.attempt(binding.runId)
          if(evType==='delivered'){
            const observed=a.worker==='DSH'?localReceipts.acpWitness(a,binding.acpTerminal,summary):
              localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,activePid,mode:'delivery'})
            const witness=readOnlyBreach?null:observed
            const {artifact,...proof}=witness||{}
            const verifiedProviderPid=Number(activePid)
            const fact=localReceipts.delivery(a,res.eventId,witness?{...proof,verifiedProviderPid}:null,
              readOnlyBreach?'本轮触发了只读边界复核，暂不送验收。':summary,
              {guardId,heldSha:guardId?observed?.artifactSha256:null})
            if(fact&&artifact)startReceiptReview(a,fact,{artifact,verifiedProviderPid})
          }else localReceipts.interruption(a,res.eventId,evType,summary)
        }catch{/* evidence unavailable is never positive acceptance */}
      }
      if(res.ok&&binding.agent==='Gemini')store.db.prepare('DELETE FROM ct_readonly_pending WHERE run=?').run(binding.runId)
      broadcast('controlTower.updated', {
        reason: `turn_${evType}`,
        workspaceId: binding.workspaceId,
        sessionId,
        runId: binding.runId,
        taskId: binding.taskId,
        agent: binding.agent,
        at: new Date().toISOString(),
      })
      return res
    } catch {
      return null
    }
  }

  const rejectSessionPermissionWaiters = (sessionId, reason = 'session_aborted') => {
    for (const [apId, waiter] of pendingPermissionWaiters.entries()) {
      if (waiter.sessionId === sessionId) {
        pendingPermissionWaiters.delete(apId)
        waiter.resolve({ approved: false, reason })
      }
    }
  }

  // Startup Reconcile：重启/崩溃自恢复，清理残留孤儿进程组并收敛卡死的 running/starting 会话
  // A restarted daemon no longer owns the old process. Never signal a
  // remembered PID or start another agent to find out whether it delivered.
  store.db.exec(`CREATE TABLE IF NOT EXISTS ct_readonly_pending(
    run TEXT PRIMARY KEY, session TEXT NOT NULL, dispatch TEXT NOT NULL, message TEXT NOT NULL,
    snapshot TEXT NOT NULL, provider INTEGER, detached INTEGER DEFAULT 0, started INTEGER NOT NULL)`)
  const detachReadTurn=id=>{
    const session=store.getSession(id)
    if(session?.agent!=='Gemini'||session.accessMode!=='read'||!session.state.dispatchId)return false
    return store.db.prepare('UPDATE ct_readonly_pending SET detached=1 WHERE session=? AND dispatch=?')
      .run(id,session.state.dispatchId).changes===1
  }
  const recoveredSessions = store.reconcileInterruptedSessions(({ id,pgid,pid }) => {
    if(!protectManagedGeminiOnRestart(store.db,id))killProcessGroup(pgid || pid, 'SIGTERM')
  },id=>Boolean(activeOrdinaryWatch(store.db,id)||freshTrial({sessionId:id})||detachReadTurn(id)))
  const recoveredOrchDispatches = store.reconcileInterruptedOrchDispatches(recoveredSessions)

  const orchNotices = []
  const MAX_ORCH_NOTICES = 100

  function pushOrchNotice(notice) {
    if (!notice || !notice.kind) return null
    const item = {
      id: notice.id || `ntc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: String(notice.kind),
      level: notice.level || (notice.kind === 'orch.escalation' || notice.kind === 'approval.created' ? 'action' : 'info'),
      workspaceId: String(notice.workspaceId || ''),
      runId: notice.runId || null,
      taskId: notice.taskId || null,
      dispatchId: notice.dispatchId || null,
      approvalId: notice.approvalId || null,
      agent: notice.agent || null,
      title: String(notice.title || '').slice(0, 140),
      summary: String(notice.summary || '').slice(0, 300),
      createdAt: notice.createdAt || new Date().toISOString(),
    }
    orchNotices.unshift(item)
    if (orchNotices.length > MAX_ORCH_NOTICES) orchNotices.length = MAX_ORCH_NOTICES
    broadcast('orch.notice', item)
    return item
  }

  // 广播事件（遵循 AionUi 原则：非 OPEN 绝不缓冲旧帧，重连后客户端拉全量快照）
  function broadcast(name, data) {
    if (name === 'pipeline.decisionResolved' && data?.pipelineId && homeSteward && typeof homeSteward.clearYellowAlert === 'function') {
      homeSteward.clearYellowAlert(data.pipelineId)
    }
    const payload = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res)
        continue
      }
      try {
        res.write(payload)
      } catch {
        sseClients.delete(res)
      }
    }
    if (name === 'approval.created' && data?.approval) {
      const ap = data.approval
      pushOrchNotice({
        kind: 'approval.created',
        level: 'action',
        workspaceId: ap.workspace_id || ap.workspaceId || '',
        approvalId: ap.id || null,
        agent: ap.agent || null,
        title: ap.title || '待人工拍板',
        summary: ap.detail || ap.title || '需要人工审批确认',
      })
    }
    if (
      name !== 'controlTower.updated' &&
      (name.startsWith('orch.') ||
        name === 'session.turnCompleted' ||
        name === 'conversation.turnCompleted' ||
        name.startsWith('approval.'))
    ) {
      broadcast('controlTower.updated', { reason: name, at: new Date().toISOString() })
    }
  }

  // 首次启动时在 02-raya-control-tower 种下 1 条真实工作区体检会话 + 1 条审批演示卡，开箱即可操作
  function seedIfEmpty() {
    if (store.listSessions().length > 0) return
    const ctx = registry.getWorkspaceContext('02')
    const s1 = store.createSession({
      id: 'sess-02-dsh-init',
      workspaceId: '02',
      agent: 'DSH',
      title: '#S-01 02-raya-control-tower 启动体检',
      state: createInitialSessionState(),
      liveStep: '空闲 · 已完成启动自检，随时可下发新任务',
    })
    store.addMessage({
      sessionId: s1.id,
      role: 'agent',
      who: 'DSH 总管',
      content: `Raya Core v1.0.0-alpha.1 已就绪（端口 ${port}，SQLite WAL 已启用）。已扫描工作区 ${ctx ? ctx.name : '02-raya-control-tower'}，读取到 ${ctx ? ctx.openLoops.length : 0} 条 Open Loops 与 ${ctx ? ctx.recentWorkorders.length : 0} 条最新工单。`,
      traceMeta: '2 步真实磁盘读取 · 启动自检',
      steps: [
        { op: 'READ', target: `${ctx ? ctx.path : '02-raya-control-tower'}/BRIEF.md`, detail: `已轻读 BRIEF.md（${ctx ? ctx.brief.split('\n').length : 0} 行）。`, ms: '8ms' },
        { op: 'READ', target: `${ctx ? ctx.path : '02-raya-control-tower'}/WORKORDERS.md`, detail: `已轻读前 30 行，解析出 ${ctx ? ctx.openLoops.filter((l) => !l.done).length : 0} 个未闭环待办。`, ms: '11ms' },
      ],
    })

    // 演示一条真实的 Route C Decision Gate（验证 trust.mjs ≥4 字拒绝理由）
    let apState = createInitialSessionState()
    apState = reduceSessionEvent(apState, { type: 'TURN_STARTED' }).state
    apState = reduceSessionEvent(apState, { type: 'REQUIRE_ACTION', kind: 'approval' }).state
    const s2 = store.createSession({
      id: 'sess-02-codex-gate',
      workspaceId: '02',
      agent: 'Codex',
      title: '#S-02 切换 Raya.app 默认入口至 8790',
      state: apState,
      liveStep: '等待人工审批（Decision Gate）· 批准或拒绝后自动解锁',
    })
    store.addMessage({
      sessionId: s2.id,
      role: 'agent',
      who: 'Codex',
      content: '已准备好将 `Raya.app` 的默认入口指向新版 `8790`（raya-core）。涉及桌面端入口变更，已触发置顶审批门禁。',
      traceMeta: '1 步策略检查 · 等待人工审批',
      steps: [
        { op: 'THOUGHT', target: '安全门禁检查', detail: '修改桌面端默认端口属于高影响变更，触发 Decision Gate 等待人工批准或填写 ≥4 字拒绝理由。', ms: '6ms' },
      ],
    })
    store.createApproval({
      sessionId: s2.id,
      workspaceId: '02',
      agent: 'Codex',
      kind: 'approval',
      title: '批准将 Raya.app 默认入口指向 raya-core (8790)',
      detail: '验证 trust.mjs 门禁：拒绝时必须填写至少 4 个字理由，决策将 append-only 落盘 data/decisions.jsonl。',
    })
  }
  if (seedDemo) seedIfEmpty()

  // 核心驱动：启动回合 + 实时推送 TraceStep + 回合结束自动事件驱动排空队列（告别 5 秒轮询）
  function startTurn(sessionId, prompt, { mode = 'direct', engine = null, runtimeMode = null, model = null, resumeWait = null } = {}) {
    const sess = store.getSession(sessionId)
    if (!sess) return
    const ws = registry.getWorkspaceContext(sess.workspaceId)
    const dispatchId = `dsp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`

    const { state: sStarting } = reduceSessionEvent(sess.state, { type: 'TURN_STARTED', dispatchId })
    store.updateSessionState(sessionId, sStarting, { liveStep: `启动中 · 正在唤醒 ${sess.agent}...` })
    broadcast('session.stateChanged', { sessionId, state: sStarting, capabilities: capabilitiesFor(sStarting) })

    const msgId = resumeWait?.message||store.addMessage({
      sessionId,
      role: 'agent',
      who: sess.agent,
      content: '正在执行中，下方思维链与工具轨迹实时更新...',
      traceMeta: '执行中...',
      steps: [],
    })
    broadcast('session.messageAdded', { sessionId, msgId })

    let lastPersistAt = 0
    const ctBinding = controlTowerTurnBindings.get(sessionId) || null
    // A recycled session may still receive exit, progress and permission callbacks
    // from its previous provider. Check ownership before *any* side effects.
    const ownsTurn = () => {
      const state = store.getSession(sessionId)?.state
      return state?.dispatchId === dispatchId && ['starting','running','waiting_approval'].includes(state.phase) &&
        (controlTowerTurnBindings.get(sessionId) || null) === ctBinding && !ctBinding?.settled
    }
    const turnBinding =
      ctBinding && !ctBinding.settled
        ? {
            runId: ctBinding.runId,
            taskId: ctBinding.taskId,
            workspaceId: ctBinding.workspaceId,
            agent: ctBinding.agent,
            ...(ctBinding.agent==='Gemini'&&localReceipts?.attempt(ctBinding.runId)?{
              saveReadBoundary:snap=>{
                const a=localReceipts.attempt(ctBinding.runId)
                if(!ownsTurn()||a?.auto_review!==1||!localReceipts.current(a)||!['git','walk'].includes(snap.mode))return
                const snapshot=JSON.stringify({mode:snap.mode,entries:[...snap.entries]})
                if(Buffer.byteLength(snapshot)>2*1024*1024)return
                store.db.prepare('INSERT INTO ct_readonly_pending(run,session,dispatch,message,snapshot,started) VALUES(?,?,?,?,?,?)')
                  .run(a.run,sessionId,dispatchId,msgId,snapshot,Date.now())
              },
              resumeWaitCount:resumeWait?.ordinal||0,isClosing:()=>closing,
              rememberUnsent:(ordinal,delay)=>{
                if(!ownsTurn()||closing||delay!==[5000,15000,30000][ordinal-1])return false
                store.db.prepare('INSERT INTO ct_unsent_wait(run,dispatch,ordinal,due,delay) VALUES(?,?,?,?,?)')
                  .run(ctBinding.runId,dispatchId,ordinal,Date.now()+delay,delay)
                broadcast('controlTower.updated',{reason:'original_seat_wait',workspaceId:ctBinding.workspaceId,runId:ctBinding.runId})
                return true
              },
              claimUnsent:ordinal=>!closing&&ownsTurn()&&store.db.prepare(
                'UPDATE ct_unsent_wait SET claimed=1 WHERE run=? AND dispatch=? AND ordinal=? AND claimed=0')
                .run(ctBinding.runId,dispatchId,ordinal).changes===1,
              mayWaitForGemini: sid=>{
                if(closing||!ownsTurn())return false
                const a=localReceipts.attempt(ctBinding.runId)
                return !!a&&a.rework_sid===sid&&!controlTower.archivedIds.has(a.root)&&localReceipts.current(a)&&
                  localReceipts.facts(a.run).at(-1)?.phase==='dispatch_requested'
              },
              observeLedger: () => captureLedger(ws.path),
              isDispatchLedger: before => ownsTurn() && verifiedLedgerInsert(before,captureLedger(ws.path),
                localReceipts.dispatchMarks(ctBinding.runId)),
              allowOwnGeminiProtocolWrites:()=>{
              const live=controlTowerTurnBindings.get(sessionId),a=localReceipts.attempt(ctBinding.runId)
              if(live!==ctBinding||live.settled||a?.session!==sessionId)return new Set()
              const witness=localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,
                activePid:store.getSession(sessionId)?.activePid,mode:'delivery'})
              const start=localReceipts.source(a.start_event,a,'started','control-tower')||
                localReceipts.source(a.start_event,a,'started','control-tower-followup')
              return allowedBoundGeminiProtocolFiles({workspacePath:ws?.path,witness,briefText:prompt,
                requestStartedAt:Date.parse(start?.created_at||'')})
            }}:{}),
            ...(ctBinding.agent==='DSH'&&localReceipts?.attempt(ctBinding.runId)?{onLocalAcpAccepted:({sid})=>{
              const cur=controlTowerTurnBindings.get(sessionId),a=localReceipts.attempt(ctBinding.runId)
              if(ownsTurn()&&cur===ctBinding&&a?.session===sessionId)localReceipts.nativeAcp(a,sid)
            },onLocalAcpDelivery:terminal=>{
              if(ownsTurn())ctBinding.acpTerminal=terminal
            }}:{}),
            ...(ctBinding.ordinaryWatchOnce?{ordinaryWatchOnce:ctBinding.ordinaryWatchOnce}:{}),
            ...(ctBinding.fresh?{nativeFresh:ctBinding.fresh,nativeFreshStateDir:effectiveGeminiTasksDir,
              onNativeFreshPhase:e=>recordFresh(ctBinding.fresh,e)}:{}),
            ...(ctBinding.supervisionMode?{supervisionMode:ctBinding.supervisionMode,supervisionDigest:ctBinding.supervisionDigest}:{}),
          }
        : null
    runtime.runTurn({
      session: store.getSession(sessionId),
      workspace: ws,
      prompt,
      mode,
      engine,
      runtimeMode,
      model,
      turnBinding,
      onT3Meta: ({ engine: eng, t3ThreadId, lastEventSeq }) => {
        if (!ownsTurn()) return
        store.updateSessionT3Meta(sessionId, { engine: eng, t3ThreadId, lastEventSeq })
      },
      onSpawn: ({ pid, pgid }) => {
        if (!ownsTurn()) return
        store.setActiveProcess(sessionId, { pid, pgid })
        if(ctBinding?.agent==='Gemini')store.db.prepare(
          'UPDATE ct_readonly_pending SET provider=? WHERE run=? AND dispatch=?').run(pid||null,ctBinding.runId,dispatchId)
      },
      onStep: (step, allSteps) => {
        if (!ownsTurn()) return
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sRun } = reduceSessionEvent(cur.state, { type: 'TRACE_STEP', substantive: true })
        const liveStep = `运行中 [${allSteps.length} 步]：${step.op} ${step.target}`
        store.updateSessionState(sessionId, sRun, { liveStep })
        const now = Date.now()
        if (now - lastPersistAt >= 200 || allSteps.length <= 2) {
          lastPersistAt = now
          store.updateMessage(msgId, { traceMeta: `${allSteps.length} 步工具调用 · 执行中...`, steps: allSteps })
        }
        broadcast('session.traceStep', { sessionId, msgId, step, liveStep, state: sRun })
      },
      onOrdinaryIntent: keys => Boolean(ctBinding&&!ctBinding.settled&&keys.runId===ctBinding.runId&&keys.taskId===ctBinding.taskId&&
        keys.sessionId===sessionId&&ctBinding.ordinaryWatchOnce&&owGate?.claim(ctBinding.ordinaryWatchOnce,keys)),
      onOrdinaryDetached: ack => {
        const cur=store.getSession(sessionId),b=controlTowerTurnBindings.get(sessionId)
        if(!cur||cur.activePid!==ack.pid||!b||b!==ctBinding||b.settled||b.runId!==ack.runId||b.taskId!==ack.taskId)return
        store.clearActiveProcess(sessionId)
        const note='监看连接已断开，尚未核实原会话结论；未取消或重派。'
        store.updateSessionState(sessionId,cur.state,{liveStep:note})
        store.addMessage({sessionId,role:'system',who:'System',content:note})
        broadcast('session.stateChanged',{sessionId,state:cur.state})
      },
      onOrdinaryStop: ack => {
        const b=controlTowerTurnBindings.get(sessionId),cur=store.getSession(sessionId)
        if(!b||b!==ctBinding||b.settled||b.runId!==ack.runId||b.taskId!==ack.taskId||cur?.activePid!==ack.pid||
          !['starting','running','waiting_approval'].includes(cur?.state?.phase))return false
        const {state:sIdle,ignored}=reduceSessionEvent(cur.state,{type:'TURN_CANCELLED'})
        if(ignored)return false
        const ev=settleControlTowerTurn(sessionId,{type:'cancelled',summary:'已按你的指令停止原会话；GeminiDock 已确认。',activePid:ack.pid})
        if(!ev||ev.ok!==true||ev.staleRunIgnored)return false
        rejectSessionPermissionWaiters(sessionId,'cancelled_by_user')
        store.clearActiveProcess(sessionId);store.updateSessionState(sessionId,sIdle,{liveStep:'已确认原会话停止'})
        broadcast('session.stateChanged',{sessionId,state:sIdle});return true
      },
      onPermissionRequest: async ({ toolCall, t3Request = null }) => {
        if (!ownsTurn()) return { approved:false, reason:'stale_turn' }
        const cur = store.getSession(sessionId)
        if (!cur) return { approved: false, reason: 'session_missing' }
        if (!t3Request && !isRiskyToolCall(toolCall, cur.accessMode)) {
          return { approved: true, reason: 'safe_auto_allow' }
        }
        const prefix = t3Request ? 'T3 受控审批' : 'ACP 权限拦截'
        const title = `${prefix}：${toolCall.title || toolCall.kind || '高风险工具调用'}`
        const detail = `工作区 ${cur.workspaceId}（${cur.accessMode} 模式）请求执行工具：${JSON.stringify(toolCall).slice(0, 300)}`
        const ap = store.createApproval({
          sessionId,
          workspaceId: cur.workspaceId,
          agent: cur.agent,
          kind: 'approval',
          title,
          detail,
        })
        const { state: sWait } = reduceSessionEvent(cur.state, { type: 'REQUIRE_ACTION', kind: 'approval' })
        store.updateSessionState(sessionId, sWait, { liveStep: `等待审批：${title.slice(0, 50)}` })
        broadcast('approval.created', { sessionId, approval: ap, t3Request })
        broadcast('session.approvalRequested', { sessionId, approval: ap, t3Request })
        broadcast('session.stateChanged', { sessionId, state: sWait, capabilities: capabilitiesFor(sWait) })
        if (gateway) {
          gateway.notify('approval', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            approvalId: ap.id,
            title,
            detail,
          }).catch(() => {})
        }
        return new Promise((resolve) => {
          pendingPermissionWaiters.set(ap.id, { resolve, sessionId, dispatchId,runId:ctBinding?.runId,taskId:ctBinding?.taskId })
        })
      },
      onDone: ({ summary, externalSid, cliExternalSid, nativeChannel, steps, touchedFiles = [], readonlyViolation = [], durationMs }) => {
        if (!ownsTurn()) return
        rejectSessionPermissionWaiters(sessionId, 'turn_completed')
        const closingPid = store.getSession(sessionId)?.activePid || null
        store.clearActiveProcess(sessionId)
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sIdle } = reduceSessionEvent(cur.state, { type: 'TURN_COMPLETED', dispatchId })
        const suffix =
          readonlyViolation.length > 0
            ? `\n\n> ⚠️ **只读越界修改告警**：检测到 ${readonlyViolation.length} 个文件变更（\`${readonlyViolation.slice(0, 6).join('`, `')}\`），已生成复核审批卡。`
            : touchedFiles.length > 0
              ? `\n\n> 📦 本轮变更文件（${touchedFiles.length}）：\`${touchedFiles.slice(0, 6).join('`, `')}\``
              : ''
        store.updateMessage(msgId, {
          content: `${summary}${suffix}`,
          traceMeta: `${steps.length} 步工具调用 · 耗时 ${durationMs}ms`,
          steps,
        })
        const nextExternalSid = externalSid || cur.externalSid
        const nextCliExternalSid = cliExternalSid || cur.cliExternalSid
        const nextNativeChannel = nativeChannel || cur.nativeChannel
        const newlyBoundCli = Boolean(
          cliExternalSid &&
          cliExternalSid !== cur.cliExternalSid &&
          cur.agent === 'Antigravity' &&
          cur.origin === 'imported' &&
          cur.nativeChannel !== 'agv-cli',
        )
        const liveStep = readonlyViolation.length
          ? `已完成（⚠️ 检测到 ${readonlyViolation.length} 个只读越界变更）`
          : newlyBoundCli
            ? `已绑定 AGV CLI 续聊通道 ${String(cliExternalSid).slice(0, 8)}（AGV 桌面端可见可续聊）`
            : `已完成 · 耗时 ${durationMs}ms（空闲）`
        store.updateSessionState(sessionId, sIdle, {
          liveStep,
          externalSid: nextExternalSid,
          cliExternalSid: nextCliExternalSid,
          nativeChannel: nextNativeChannel,
        })
        try {
          orchEngine.settleChildSessionExit(sessionId, { failed: false, reason: 'exited_without_receipt' })
        } catch { /* ignore */ }
        let guardId=null
        if (readonlyViolation.length > 0) {
          const ap = store.createApproval({
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            kind: 'readonly_review',
            title: `只读越界修改复核（${readonlyViolation.length} 个文件）`,
            detail: `只读会话检测到文件变更：${readonlyViolation.join(', ')}。请复核变更。此操作不会回滚文件或授权工具。`,
          })
          guardId=ap.id
          broadcast('approval.created', { sessionId, approval: ap })
        }
        settleControlTowerTurn(sessionId, {
          type: 'delivered',
          summary: summary || `${cur.agent} 执行完成`,
          artifacts: touchedFiles, activePid: closingPid,guardId,readOnlyBreach:readonlyViolation.length>0,
        })
        const turnDonePayload = {
          sessionId,
          dispatchId,
          durationMs,
          touchedFiles,
          readonlyViolation,
          state: sIdle,
          externalSid: nextExternalSid,
          cliExternalSid: nextCliExternalSid,
          nativeChannel: nextNativeChannel,
        }
        broadcast('conversation.turnCompleted', turnDonePayload)
        broadcast('session.turnCompleted', turnDonePayload)
        if (pipelineRunner) {
          pipelineRunner.onSessionCompleted({ sessionId, summary, touchedFiles }).catch(() => {})
        }
        if (gateway) {
          gateway.notify('completed', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            summary,
            touchedFiles,
            durationMs,
          }).catch(() => {})
        }

        // 事件驱动排空队列（AionUi 核心模式：不轮询，turnCompleted 立刻消费下一条）
        const nextQueued = store.dequeueNext(sessionId)
        if (nextQueued) {
          store.addMessage({
            sessionId,
            role: 'system',
            who: 'Queue Dispatcher',
            content: `▶ 自动消费排队指令：${nextQueued.text.slice(0, 80)}`,
          })
          setImmediate(() => startTurn(sessionId, nextQueued.text, { mode: 'queued-drain' }))
        } else {
          setImmediate(() => drainParentOrchInbox(sessionId))
        }
      },
      onError: (reason) => {
        if (!ownsTurn()) return
        if(ctBinding?.closingFresh)return
        if(ctBinding?.fresh){
          // A disconnected bridge does not prove the native conversation stopped.
          const cur=store.getSession(sessionId);const {state}=reduceSessionEvent(cur.state,{type:'REQUIRE_ACTION',kind:'question'})
          store.clearActiveProcess(sessionId);store.updateSessionState(sessionId,state,{liveStep:'原生回执未确认；不重派'})
          store.updateMessage(msgId,{content:String(reason),traceMeta:'单票原生状态未确认，不重派'})
          broadcast('session.stateChanged',{sessionId,state});return
        }
        rejectSessionPermissionWaiters(sessionId, 'turn_failed')
        store.clearActiveProcess(sessionId)
        const cur = store.getSession(sessionId)
        if (!cur) return
        const { state: sErr } = reduceSessionEvent(cur.state, { type: 'TURN_FAILED', reason })
        store.updateMessage(msgId, { content: `执行中断：${reason}`, traceMeta: '执行失败' })
        store.updateSessionState(sessionId, sErr, { liveStep: `异常：${String(reason).slice(0, 60)}` })
        try {
          orchEngine.settleChildSessionExit(sessionId, { failed: true, reason })
        } catch { /* ignore */ }
        settleControlTowerTurn(sessionId, {
          type: 'failed',
          summary: String(reason || '任务执行异常退出'),
        })
        broadcast('session.stateChanged', { sessionId, state: sErr })
        if (gateway) {
          gateway.notify('alert', {
            sessionId,
            workspaceId: cur.workspaceId,
            agent: cur.agent,
            reason,
          }).catch(() => {})
        }
      },
    })
  }

  const findManualWriteConflict = (workspaceId, excludeSessionId = null) => {
    const holder = store.getWorkspaceWriteHolder(workspaceId, excludeSessionId)
    if (holder) return holder
    const leases = typeof store.listActiveWriteLeases === 'function'
      ? store.listActiveWriteLeases(workspaceId)
      : [store.findActiveWriteLease(workspaceId)].filter(Boolean)
    const conflictLease = leases.find((l) => l && (!excludeSessionId || l.toSessionId !== excludeSessionId))
    if (conflictLease) {
      return {
        id: conflictLease.toSessionId || conflictLease.id,
        agent: conflictLease.toAgent || 'Orch',
        dispatchId: conflictLease.id,
      }
    }
    return null
  }

  // 内部共享动作（供 HTTP API 与 ChannelGateway/飞书 复用）
  const dispatchNewSessionInternal = async ({
    workspaceId = '02',
    agent = 'DSH',
    accessMode = 'read',
    engine = null,
    runtimeMode = null,
    title,
    prompt,
  }) => {
    const mode = accessMode === 'write' ? 'write' : 'read'
    if (mode === 'write' && prompt && String(prompt).trim()) {
      const holder = findManualWriteConflict(workspaceId)
      if (holder) {
        return {
          ok: false,
          status: 409,
          code: 'workspace_write_locked',
          holderSessionId: holder.id,
          error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请等待结束、改用只读会话或走 worktree`,
        }
      }
    }
    const id = `sess-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
    store.createSession({
      id,
      workspaceId,
      agent,
      title: String(title || `#S-新任务 (${agent})`).slice(0, 80),
      accessMode: mode,
      engine: engine === 't3' ? 't3' : 'native',
      state: createInitialSessionState(),
    })
    broadcast('conversation.listChanged', { workspaceId, sessionId: id })
    if (prompt && String(prompt).trim()) {
      store.addMessage({ sessionId: id, role: 'user', who: 'Owner', content: String(prompt).trim() })
      startTurn(id, String(prompt).trim(), { mode: 'new-session', engine, runtimeMode })
    }
    return { ok: true, status: 200, session: store.getSession(id) }
  }

  const sendToSessionInternal = async (sessionId, { text, mode = 'queue' }) => {
    const sess = store.getSession(sessionId)
    if (!sess) return { ok: false, status: 404, error: '会话不存在' }
    if (receiptFlowJournal.ordinaryTechnicalSession(sessionId)) return {ok:false,status:409,
      code:'ORDINARY_TECH_REVIEW_SCOPED_REWORK_ONLY',error:'受控技术验收续做须绑定当前退回；未发送。'}
    const v = validateQueueItem(text, store.listQueued(sessionId))
    if (!v.ok) return { ...v, status: v.code === 'queueFull' || v.code === 'queueTooLarge' ? 409 : 400 }

    const prof = runtime.getAgentCatalog().find((a) => a.id === sess.agent) || {
      acceptsProactiveInput: true,
      nativeSteer: false,
    }
    const receipt = computeCommandAdmission(sess.state, {
      mode: mode === 'steer' ? 'steer' : 'queue',
      acceptsProactiveInput: prof.acceptsProactiveInput,
      nativeSteer: prof.nativeSteer,
    })
    if (!receipt.accepted) return { ok: false, status: 409, ...receipt }

    if (receipt.admission === ADMISSION.STARTED) {
      if (sess.accessMode === 'write') {
        const holder = findManualWriteConflict(sess.workspaceId, sessionId)
        if (holder) {
          return {
            ok: false,
            status: 409,
            code: 'workspace_write_locked',
            holderSessionId: holder.id,
            error: `工作区 ${sess.workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中`,
          }
        }
      }
      store.addMessage({ sessionId, role: 'user', who: 'Owner（直接下发）', content: v.text })
      startTurn(sessionId, v.text, { mode: 'direct' })
    } else if (receipt.admission === ADMISSION.QUEUED) {
      store.enqueue({ sessionId, text: v.text, mode: 'queue' })
      store.addMessage({ sessionId, role: 'user', who: 'Owner（已入队 · 等本回合结束自动执行）', content: v.text })
      broadcast('session.queueChanged', { sessionId, queue: store.listQueued(sessionId) })
    } else if (receipt.admission === ADMISSION.NO_TURN) {
      if (receipt.steerStrategy === 'native_steer') {
        const steered = await runtime.nativeSteer(sessionId, v.text)
        if (steered && steered.ok && steered.steered) {
          store.addMessage({ sessionId, role: 'user', who: 'Owner（原生 Steer 插话 · 未中断当前轮）', content: v.text })
          return { ok: true, status: 200, receipt: { ...receipt, steered: true } }
        }
      }
      await runtime.abort(sessionId)
      store.clearActiveProcess(sessionId)
      store.addMessage({ sessionId, role: 'user', who: 'Owner（中止当前轮并重派）', content: v.text })
      startTurn(sessionId, v.text, { mode: 'steer' })
    }
    return { ok: true, status: 200, receipt }
  }

  function decidePostflight(apId,check){
    const ap=store.getApproval(apId)
    // Postflight review has no live tool waiter. Never reset a reused session.
    if(ap?.status!=='pending')return {ok:false,status:409,code:'REVIEW_ALREADY_DECIDED',error:'该审批单已处理，无需重复操作'}
    const row=localReceipts&&store.db.prepare("SELECT run FROM ct_local_receipt_v2_facts WHERE phase='delivery_unverified' AND json_extract(body,'$.guardId')=?").get(apId)
    const a=row&&localReceipts.attempt(row.run)
    let witness, held
    if(a && check.decision==='approve'){
      const facts=localReceipts.facts(a.run)
      held=facts.at(-1)
      const ack=facts.find(x=>x.phase==='native_acknowledged')
      if(a.session!==ap.session_id||a.workspace!==ap.workspace_id||a.worker!==ap.agent||
         held?.guardId!==apId||!localReceipts.deliveryCurrent(a,held))return {ok:false,status:409,code:'STALE_READONLY_REVIEW',error:'该只读复核已过期或对应轮次已变化'}
      if(held.heldSha && ack){
        if(a.worker==='Gemini'){
          const activePid=exactProviderPidForRecordedDelivery(effectiveGeminiTasksDir,ack)
          witness=localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,activePid,mode:'delivery',maxObservationAgeMs:Infinity})
          if(!witness || witness.artifactSha256!==held.heldSha || witness.nativeSid!==ack.nativeSid ||
            witness.nativeReceiptId!==ack.nativeReceiptId)return {ok:false,status:409,code:'REVIEW_ARTIFACT_CHANGED',error:'原交付文本与复核指纹不一致或缺少原始回执，未批准放行'}
          witness.verifiedProviderPid=activePid
        }else if(a.worker==='DSH'){
          const msg=store.db.prepare("SELECT content FROM messages WHERE session_id=? AND role='agent' ORDER BY rowid DESC LIMIT 1").get(a.session)
          const rawText=typeof msg?.content==='string'?msg.content:''
          witness=rawText?localReceipts.acpWitness(a,{sid:ack.nativeSid,text:rawText},rawText):null
          if((!witness || witness.artifactSha256!==held.heldSha) && rawText.includes('\n\n> ⚠️ **只读越界修改告警**')){
            const baseText=rawText.split('\n\n> ⚠️ **只读越界修改告警**')[0]
            witness=baseText?localReceipts.acpWitness(a,{sid:ack.nativeSid,text:baseText},baseText):null
          }
          if(!witness || witness.artifactSha256!==held.heldSha || witness.nativeSid!==ack.nativeSid ||
            witness.nativeReceiptId!==ack.nativeReceiptId)return {ok:false,status:409,code:'REVIEW_ARTIFACT_CHANGED',error:'DSH 原交付文本与复核指纹不一致或缺少原始回执，未批准放行'}
        }else{
          return {ok:false,status:409,code:'REVIEW_ARTIFACT_CHANGED',error:'原交付文本与复核指纹不一致或缺少原始回执，未批准放行'}
        }
      }
    }
    let delivery
    const decided=taskGraph._inTransaction(()=>{
      if(witness){
        delivery=localReceipts.delivery(a,held.sourceEventId,witness,'',{reconciles:held.eventId,guardId:apId})
        if(!delivery)throw Error('STALE_READONLY_REVIEW')
      }
      return store.decideApproval(apId,{decision:check.decision,reason:check.reason})
    })
    if(delivery)startReceiptReview(a,delivery,witness)
    broadcast('controlTower.updated',{reason:'readonly_review',sessionId:ap.session_id,workspaceId:ap.workspace_id})
    return {ok:true,status:200,approval:decided,resumedLiveTurn:false,deliveryVerified:!!delivery}
  }

  const decideApprovalInternal = async (apId, { decision, reason }) => {
    const ap = store.getApproval(apId)
    if (!ap) return { ok: false, status: 404, error: '审批单不存在' }
    const check = validateApprovalDecision({ decision, reason })
    if (!check.ok) return { ...check, status: 400 }
    if(ap.kind==='readonly_review')return decidePostflight(apId,check)
    if(ap.kind==='approval'&&localReceipts?.ownsSession(ap.session_id)&&
       !localReceipts.liveApproval(ap,pendingPermissionWaiters.get(apId)))
      return {ok:false,status:409,code:'LOCAL_RECEIPT_APPROVAL_NOT_LIVE',error:'这一轮已不在等待该审批，没有更改或重派。'}


    // Step 1: decision_gate 统一交给协同引擎（含首次决议锁定与任务联动）
    if (ap.kind === 'decision_gate') {
      try {
        const result = await orchEngine.resolveGate({
          approvalId: apId,
          decision: check.decision,
          reason: check.reason,
        })
        return {
          ok: true,
          status: 200,
          orch: true,
          approval: result.approval,
          task: result.task,
          dispatch: result.dispatch,
        }
      } catch (err) {
        return {
          ok: false,
          status: (err && err.status) || 400,
          code: err && err.code,
          error: String((err && err.message) || err),
        }
      }
    }

    const decided = store.decideApproval(apId, { decision: check.decision, reason: check.reason })
    const waiter = pendingPermissionWaiters.get(apId)
    const sess = store.getSession(ap.session_id)
    if (waiter) {
      pendingPermissionWaiters.delete(apId)
      if (sess) {
        const { state: sResumed } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
        store.updateSessionState(sess.id, sResumed, {
          liveStep: check.decision === 'approve' ? '审批已通过 · 继续执行工具调用...' : `审批已拒绝（${check.reason}）· 已通知 Agent`,
        })
        store.addMessage({
          sessionId: sess.id,
          role: 'system',
          who: 'Decision Gate · L1 实时拦截',
          content:
            check.decision === 'approve'
              ? `✅ 人工已批准（恢复挂起工具）：${ap.title}`
              : `⛔ 人工已拒绝（理由：${check.reason}），已向 ACP 返回拒绝并落盘 decisions.jsonl。`,
        })
        broadcast('session.stateChanged', { sessionId: sess.id, state: sResumed })
      }
      waiter.resolve({ approved: check.decision === 'approve', reason: check.reason })
    } else if (sess) {
      const { state: s1 } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
      const { state: s2 } = reduceSessionEvent(s1, { type: 'RESET_TO_IDLE' })
      store.updateSessionState(sess.id, s2, {
        liveStep: check.decision === 'approve' ? '审批已通过 · 空闲' : `审批已拒绝（${check.reason}）`,
      })
      store.addMessage({
        sessionId: sess.id,
        role: 'system',
        who: 'Decision Gate · decisions.jsonl',
        content: check.decision === 'approve' ? `✅ 人工已批准：${ap.title}` : `⛔ 人工已拒绝（理由：${check.reason}），已落盘 decisions.jsonl。`,
      })
      broadcast('session.stateChanged', { sessionId: sess.id, state: s2 })
    }
    return { ok: true, status: 200, approval: decided, resumedLiveTurn: Boolean(waiter) }
  }

  const sessionImporter = new SessionImporter({
    store,
    registry,
    paths: importerPaths,
  })

  const rayaBrain =
    customRayaBrain ||
    new RayaBrain({
      store,
      registry,
      agentRegistry: runtime.agentRegistry,
      disableLocalCli: disableBrainLocalCli,
    })

  pipelineRunner = new PipelineRunner({
    store,
    registry,
    dispatchTurn: dispatchNewSessionInternal,
    broadcast,
    onYellowEscalate: async ({ pipeline, escalation }) => {
      const alertPayload = {
        pipelineId: pipeline.id,
        workspaceId: pipeline.workspaceId,
        title: pipeline.title,
        summary: escalation.decisionPrompt || escalation.reason,
        reason: escalation.reason,
        options: escalation.options,
        escalatedAt: escalation.escalatedAt,
      }
      if (homeSteward && typeof homeSteward.pushYellowAlert === 'function') {
        homeSteward.pushYellowAlert(alertPayload)
      }
      broadcast('home.yellowAlert', alertPayload)
      if (gateway) {
        await gateway.notify('yellow_escalate', alertPayload).catch(() => {})
      }
    },
  })

  function drainParentOrchInbox(sessionId) {
    // A turn may have scheduled this callback immediately before shutdown.
    if (closing || disableOrchAutoWake || !sessionId) return null
    const sess = store.getSession(sessionId)
    if (!sess || !sess.state || sess.state.phase !== 'idle') return null
    const unread = store
      .listOrchInbox(sessionId, { unreadOnly: true })
      .filter((m) => m && m.kind === 'worker_done')
    if (unread.length === 0) return null
    store.markOrchMessagesRead(unread.map((m) => m.id))
    const sections = unread.map((m) => {
      const p = m && m.payload && typeof m.payload === 'object' ? m.payload : {}
      const toAgent = p.toAgent || '子 Agent'
      const tId = m.taskId || p.taskId || '(unknown)'
      const dId = m.dispatchId || p.dispatchId || '(unknown)'
      const files = Array.isArray(p.files) ? p.files : []
      if (p.status === 'failed') {
        return [
          `[Raya 跨 Agent 失败回执] ${toAgent} 执行失败`,
          `任务：${tId} · 派单：${dId}`,
          `失败说明：${String(p.summary || p.reason || '').slice(0, 1600) || '(无失败说明)'}`,
          `相关文件：${files.length ? files.slice(0, 20).join(', ') : '(无)'}`,
          '请检查失败原因并决定是否返工、改派或人工介入。',
        ].join('\n')
      }
      return [
        `[Raya 跨 Agent 验收唤醒] ${toAgent} 已完工`,
        `任务：${tId} · 派单：${dId}`,
        `结论：${String(p.summary || '').slice(0, 1600) || '(无结论)'}`,
        `变更文件：${files.length ? files.slice(0, 20).join(', ') : '(无)'}`,
        '请核对交付物并完成本轮验收；如需返工请走 raya_orch_done 的失败回执或返工指令。',
      ].join('\n')
    })
    const wakePrompt = sections.join('\n\n')
    const last = unread[unread.length - 1]
    const lastPayload = last && last.payload && typeof last.payload === 'object' ? last.payload : {}
    store.addMessage({
      sessionId,
      role: 'user',
      who: 'Orch Dispatcher',
      content: wakePrompt,
      traceMeta: `orch.auto_wake · count=${unread.length} · run=${last.runId || ''} · task=${last.taskId || ''} · dispatch=${last.dispatchId || ''} · agent=${lastPayload.toAgent || '子 Agent'}`,
    })
    try {
      startTurn(sessionId, wakePrompt, { mode: 'orch-wake' })
    } catch { /* 自动唤醒失败由 inbox 回执兜底，绝不打断主会话状态机 */ }
    return { ok: true, sessionId, drained: unread.length }
  }

  // Step 1: 跨 Agent 互派闭环内核（邮箱 / 写租约 / 权限红线 / DecisionGate / 级联停止）
  const orchEngine = new OrchestrationEngine({
    store,
    runtime,
    onEvent: (name, payload) => {
      const p = payload && typeof payload === 'object' ? payload : {}
      let workspaceId = p.workspaceId || ''
      let agent = p.agent || p.toAgent || null
      try {
        const dispatch = p.dispatchId ? store.getOrchDispatch(p.dispatchId) : null
        const run = p.runId ? store.getOrchRun(p.runId) : null
        workspaceId = workspaceId || dispatch?.workspaceId || run?.workspaceId || ''
        agent = agent || dispatch?.toAgent || null
        ontothinkBridge.recordOrchEvent(name, { ...p, workspaceId, agent })
      } catch { /* 知识衔接层落盘异常绝不阻断协同主链路 */ }
      broadcast(name, payload)
      if (name === 'orch.worker_done' || name === 'orch.gate_resolved' || name === 'orch.escalation' || name === 'orch.gate_requested') {
        const titleMap = {
          'orch.worker_done': `${agent || '子 Agent'} 已完工回执`,
          'orch.gate_resolved': `决策门禁已决议（${p.decision || 'decided'}）`,
          'orch.escalation': `${agent || '子 Agent'} 触发熔断升级，等待人工介入`,
          'orch.gate_requested': `${agent || '子 Agent'} 请求人工拍板`,
        }
        pushOrchNotice({
          kind: name === 'orch.gate_requested' ? 'approval.created' : name,
          level: name === 'orch.escalation' || name === 'orch.gate_requested' ? 'action' : 'info',
          workspaceId,
          runId: p.runId || null,
          taskId: p.taskId || null,
          dispatchId: p.dispatchId || null,
          approvalId: p.approvalId || null,
          agent,
          title: titleMap[name] || name,
          summary: p.summary || p.question || p.reason || p.message || '',
        })
      }
    },
    onWakeSession: ({ sessionId, runId, taskId, dispatchId, message, dispatch }) => {
      const sess = store.getSession(sessionId)
      if (!sess) return null
      const shouldAutoStart =
        !disableOrchAutoWake &&
        message &&
        message.kind === 'worker_done' &&
        sess.state &&
        sess.state.phase === 'idle'
      const liveStep =
        message && message.kind === 'gate_resolved'
          ? '协同决策门禁已决议 · 等待子 Agent 继续'
          : message && message.kind === 'question'
            ? '协同子 Agent 提问 · 等待你回复'
            : message && message.status === 'failed'
              ? '协同子任务失败 · 等待返工决策'
              : shouldAutoStart
                ? '协同子任务已回执 · 正在自动唤醒主会话验收'
                : '协同子任务已回执 · 空闲'
      store.updateSessionState(sessionId, sess.state, { liveStep })
      broadcast('orch.wake', { sessionId, runId, taskId, dispatchId, message })
      broadcast('conversation.listChanged', { workspaceId: sess.workspaceId, sessionId })
      if (message && message.kind === 'worker_done') {
        drainParentOrchInbox(sessionId)
      } else if (
        !disableOrchAutoWake &&
        message &&
        message.kind === 'gate_resolved' &&
        message.decision === 'approved' &&
        sess.state &&
        sess.state.phase !== 'starting' &&
        sess.state.phase !== 'running'
      ) {
        const resumePrompt = [
          '[Raya 决策门禁已批准] 人工已批准你的决策请求，请继续执行当前任务。',
          `任务：${taskId} · 派单：${dispatchId}`,
          message.reason ? `审批意见：${String(message.reason).slice(0, 800)}` : null,
          '完成后请调用 raya-orch done 回执结果。',
        ]
          .filter(Boolean)
          .join('\n')
        store.addMessage({
          sessionId,
          role: 'user',
          who: 'Decision Gate',
          content: resumePrompt,
          traceMeta: `orch.gate_resume · run=${runId} · task=${taskId} · dispatch=${dispatchId}`,
        })
        try {
          startTurn(sessionId, resumePrompt, { mode: 'orch-gate-resume', model: dispatch?.toModel || null })
        } catch { /* 门禁恢复启动失败由 inbox 兜底 */ }
      }
      return { ok: true, sessionId }
    },
    dispatchChild: async ({
      runId,
      taskId,
      dispatchId,
      workspaceId,
      fromSessionId,
      toAgent,
      toModel,
      title,
      prompt,
      spec,
      writeScope,
      reuseSessionId = null,
      rework = false,
    }) => {
      const existingSess = reuseSessionId ? store.getSession(reuseSessionId) : null
      const id = existingSess
        ? existingSess.id
        : `sess-orch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
      const accessMode = writeScope === 'read-only' ? 'read' : 'write'
      const ws = registry.getWorkspaceContext(workspaceId)
      const sourceCwd = ws && ws.path ? ws.path : null

      // 跨 Agent 对话无缝衔接：注入 OntoThink 上下文包 + 父会话最近 4 条有效对话摘要
      let contextPack = null
      try {
        contextPack = ontothinkBridge.buildContextPack({
          workspaceId,
          query: title || spec || '',
          maxChars: 2400,
        })
      } catch { /* 上下文包构建失败不阻断派单 */ }
      const parentSess = fromSessionId ? store.getSession(fromSessionId) : null
      const rawParentMsgs = Array.isArray(parentSess?.messages) ? parentSess.messages : []
      const dialogMsgs = rawParentMsgs.filter(
        (m) => m && ['user', 'agent', 'assistant'].includes(m.role) && String(m.content || '').trim(),
      )
      const recentParentMessages = (dialogMsgs.length > 0 ? dialogMsgs : rawParentMsgs)
        .filter((m) => m && String(m.content || '').trim())
        .slice(-4)
        .map((m) => ({
          role: m.role,
          who: m.who || m.role,
          content: String(m.content || '').trim().slice(0, 300),
        }))
      const enrichedPrompt = composeChildHandoffPrompt({
        contextPack,
        recentParentMessages,
        preamble: prompt,
        spec,
      })

      if (existingSess) {
        store.updateSessionState(id, existingSess.state, {
          liveStep: `跨 Agent 返工 · ${toAgent} 执行中`,
        })
      } else {
        store.createSession({
          id,
          workspaceId,
          agent: toAgent,
          accessMode,
          sourceCwd,
          title: `#Orch ${String(title || '跨 Agent 派单').slice(0, 60)}`,
          state: createInitialSessionState(),
          liveStep: `跨 Agent 派单 · ${toAgent} 执行中`,
        })
      }
      store.addMessage({
        sessionId: id,
        role: 'system',
        who: 'Orch Dispatcher',
        content: enrichedPrompt,
        traceMeta: `orch.${rework ? 'rework' : 'dispatch'} · run=${runId} · task=${taskId} · dispatch=${dispatchId}${toModel ? ` · model=${toModel}` : ''}`,
      })
      broadcast('conversation.listChanged', { workspaceId, sessionId: id })
      // 落库完成后异步启动子回合，避免派单事务被回合事件重入；启动前二次确认派单与运行未取消
      setImmediate(() => {
        try {
          const curDispatch = store.getOrchDispatch(dispatchId)
          const curRun = store.getOrchRun(runId)
          if (!curDispatch || curDispatch.status !== 'running' || !curRun || curRun.status === 'cancelled') return
          startTurn(id, enrichedPrompt, { mode: rework ? 'orch-rework' : 'orch-dispatch', model: toModel || null })
        } catch { /* 子回合失败由 dispatch 状态与回执兜底 */ }
      })
      return { ok: true, sessionId: id, prompt: enrichedPrompt }
    },
  })

  gateway = new ChannelGateway({
    store,
    runtime,
    rayaBrain,
    pipelineRunner,
    dispatchNewSession: dispatchNewSessionInternal,
    sendToSession: sendToSessionInternal,
    decideApproval: decideApprovalInternal,
  })
  const feishu = customFeishuChannel || new FeishuWsChannel({ gateway })
  gateway.registerChannel('feishu', feishu)

  homeSteward = new HomeSteward({
    store,
    registry,
    runtime,
    rayaBrain,
    externalBridgeInboxPath,
    calendarCachePath,
  })

  const watcher = new WorkspaceWatcher({
    registry,
    onChange: (ev) => {
      broadcast('workspace.deliverablesChanged', ev)
    },
  })

  taskGraph = new TaskGraph({ db: store.db, broadcast })

  // Startup Reconcile：收敛上次崩溃/重启时仍停留在 running 的控制塔直派 run，防止僵尸进行中小票
  const reconciledReceiptLifecycles=[]
  if (Array.isArray(recoveredSessions) && recoveredSessions.length > 0 && store.db) {
    try {
      const recoveredSet = new Set(recoveredSessions)
      const staleCtRuns = store.db
        .prepare("SELECT id, task_id, session_ref FROM ct_runs WHERE status = 'running'")
        .all()
      for (const row of staleCtRuns) {
        if (row.session_ref && recoveredSet.has(row.session_ref)) {
          if(freshTrial({runId:row.id})){
            const cur=store.getSession(row.session_ref), {state}=reduceSessionEvent(cur.state,{type:'REQUIRE_ACTION',kind:'question'})
            store.updateSessionState(row.session_ref,state,{liveStep:'桥接已断开，原生状态待查，不重派'});continue
          }
          const scoped=protectManagedGeminiOnRestart(store.db,row.session_ref)
          const e=taskGraph.recordEvent({
            runId: row.id,
            taskId: row.task_id,
            type: 'failed',
            summary: scoped?'Raya 执行桥因重启中断；原生任务状态需重新核验':'进程重启中断，已自动收敛',
            ...(scoped?{decision:'raya-restart-detached'}:{}),
            source: 'startup-reconcile',
          })
          if(scoped&&e?.ok&&!e.deduplicated&&!e.staleRunIgnored&&e.eventId)
            reconciledReceiptLifecycles.push({runId:row.id,eventId:e.eventId})
        }
      }
    } catch {
      // ignore startup reconcile errors
    }
  }

  const effectiveGeminiTasksDir =
    controlTowerGeminiTasksDir !== undefined
      ? controlTowerGeminiTasksDir
      : process.env.GEMINI_APP_RUN_STATE_DIR
        ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
        : '/tmp/gemini-app-run-state/tasks'

  const geminiManualWatcher = new GeminiManualWatcher({
    stateFilePath: path.join(store.dataDir || dataDir, 'gemini-manual-sessions.json'),
    getExcludedConvIds: () => {
      const ids = new Set()
      if (effectiveGeminiTasksDir && existsSync(effectiveGeminiTasksDir)) {
        try {
          for (const name of readdirSync(effectiveGeminiTasksDir)) {
            if (!name.endsWith('.json')) continue
            try {
              const raw = JSON.parse(readFileSync(path.join(effectiveGeminiTasksDir, name), 'utf8'))
              const cid = raw?.conv_id || raw?.external_sid || raw?.externalSid
              if (cid && String(cid).trim()) ids.add(String(cid).trim())
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      if (store.db) {
        try {
          for (const row of store.db.prepare("SELECT external_sid FROM sessions WHERE external_sid IS NOT NULL AND external_sid != ''").all()) {
            if (row?.external_sid) ids.add(String(row.external_sid).trim())
          }
        } catch { /* ignore */ }
        try {
          for (const row of store.db.prepare("SELECT session_ref FROM ct_runs WHERE session_ref IS NOT NULL AND session_ref != ''").all()) {
            if (row?.session_ref) ids.add(String(row.session_ref).trim())
          }
        } catch { /* ignore */ }
      }
      return ids
    },
    onChanged: () => {
      broadcast('controlTower.updated', { reason: 'gemini_manual_updated', at: new Date().toISOString() })
    },
  })

  const controlTower = new ControlTower({
    store,
    registry,
    taskGraph,
    broadcast,
    geminiManualWatcher,
    ...(controlTowerGeminiTasksDir !== undefined ? { geminiTasksDir: controlTowerGeminiTasksDir } : {}),
    ...(controlTowerStateFilePath !== undefined ? { stateFilePath: controlTowerStateFilePath } : {}),
    ...(controlTowerAntigravityBrainDirs !== undefined ? { antigravityBrainDirs: controlTowerAntigravityBrainDirs } : {}),
    ...(controlTowerPersistArchivedFn !== null && controlTowerPersistArchivedFn !== undefined ? { persistArchivedFn: controlTowerPersistArchivedFn } : {}),
  })

  // The original App startup supplies no authority by default. Existing
  // enrolled workflows keep their guard across a restart without the adapter.
  const receiptFlowJournal = new VerifiedReceiptFlowJournal({
    db: store.db, graph: taskGraph, authority: receiptFlowAuthority,
    hasNativeArchive: (id) => controlTower.archivedIds.has(id), authorizeOwnerAction:receiptOwnerActionAuthorizer, delegateRead:delegatedRead, emit: broadcast,
  })
  controlTower.receiptFlowJournal = receiptFlowJournal
  const localReceipts=localReceiptEnabled?new LocalReceiptV2({db:store.db,graph:taskGraph,emit:broadcast,
    liveApprovalsFor:a=>[...pendingPermissionWaiters].flatMap(([id,waiter])=>{
      if(waiter.runId!==a.run||waiter.taskId!==a.task||waiter.sessionId!==a.session)return []
      const ap=store.getApproval(id)
      return localReceipts.liveApproval(ap,waiter)?[{id:'local-approval:'+id,approvalId:id,kind:ap.kind,
        status:'pending_approval',agent:ap.agent,title:String(ap.title||'').slice(0,140),
        summary:String(ap.detail||'').slice(0,300),runId:a.run,taskId:a.task,time:ap.created_at}]:[]
    }).concat((()=>{
      const held=localReceipts.facts(a.run).at(-1)
      if(held?.phase!=='delivery_unverified'||!held.guardId||!localReceipts.deliveryCurrent(a,held))return []
      const ap=store.getApproval(held.guardId)
      if(ap?.kind!=='readonly_review'||ap.status!=='pending'||ap.session_id!==a.session||
         ap.workspace_id!==a.workspace||ap.agent!==a.worker)return []
      return [{id:'local-approval:'+ap.id,approvalId:ap.id,kind:ap.kind,status:'pending_approval',
        agent:ap.agent,title:ap.title,summary:ap.detail,runId:a.run,taskId:a.task,time:ap.created_at}]
    })())}):null
  controlTower.localReceiptV2=localReceipts
  function localReceiptGeminiEvidence(a,{stateDir,filename,activePid,mode,maxObservationAgeMs}){
    if(a?.worker!=='Gemini'||!localReceipts.current(a))return null
    const s=store.db.prepare('SELECT id,workspace_id,agent,active_pid,source_cwd,origin,external_sid FROM sessions WHERE id=?').get(a.session)
    const started=Date.parse((localReceipts.source(a.start_event,a,'started','control-tower')||
      localReceipts.source(a.start_event,a,'started','control-tower-followup'))?.created_at||'')
    if(s?.workspace_id!==a.workspace||s.agent!=='Gemini'||s.origin!=='raya'||!Number.isFinite(started))return null
    const rows=store.db.prepare("SELECT role,who,created_at,steps_json FROM messages WHERE session_id=? AND role='agent' ORDER BY created_at DESC LIMIT 16").all(a.session)
    const binding={
      runId:a.run,pid:activePid??s.active_pid,workspacePath:registry.getWorkspaceContext(a.workspace)?.path,
      sessionCwd:s.source_cwd,externalSid:s.external_sid,nativeContinuationSid:a.rework_sid,
      requestStartedAt:started,briefPath:exactRayaGeminiBrief(rows,a.run,started)}
    if(mode==='seal'){
      const turn=controlTowerTurnBindings.get(a.session)
      const detached=!turn&&activePid&&store.db.prepare(
        'SELECT 1 FROM ct_readonly_pending WHERE run=? AND provider=? AND detached=1').get(a.run,activePid)
      if(a.auto_review!==1||(!detached&&(turn?.runId!==a.run||turn.settled||turn.taskId!==a.task)))return null
      const ack=localReceipts.facts(a.run).at(-1)
      if(ack?.phase!=='native_acknowledged')return null
      const seal=sealStoppedJson({stateDir,filename,binding,ack,criteria:a.criteria})
      if(seal)console.info('Raya JSON transport seal',a.run,seal.nativeReceiptId,seal.payloadSha256)
      return seal
    }
    return readGeminiCaseEvidence({stateDir,filename,mode,includeArtifact:mode==='delivery',maxObservationAgeMs,binding})
  }
  if (receiptFlowAuthority||localReceipts) controlTower.onReceiptFlowManifest = (filename) => {
    const name=String(filename||'')
    const flowRunId=receiptFlowRunForManifest(effectiveGeminiTasksDir,name)
    if(!flowRunId)return
    const a=localReceipts?.attempt(flowRunId)
    if(a){
      const proof=localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,filename:name,mode:'intake'})
      if(proof)localReceipts.native(a,{nativeSid:proof.nativeSid,nativeReceiptId:proof.nativeReceiptId})
      else localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,filename:name,mode:'seal'})
    }
    if (!receiptFlowAuthority||!receiptFlowJournal.tracks(flowRunId)) return
    const run = store.db.prepare('SELECT t.workspace_id FROM ct_runs r JOIN ct_tasks t ON t.id=r.task_id WHERE r.id=?').get(flowRunId)
    if (!run) return
    const workspacePath = registry.getWorkspaceContext(run.workspace_id)?.path
    if (workspacePath) receiptFlowJournal.observeLocalGemini({
      type:'native', stateDir:effectiveGeminiTasksDir,filename:String(filename),workspacePath,
    })
  }
  taskGraph.receiptFlowJournal = receiptFlowJournal
  for(const x of reconciledReceiptLifecycles)
    receiptFlowJournal.observeLocalGemini({...x,type:'interrupted'})

  const scheduler = new RayaScheduler({
    dispatchJob: dispatchNewSessionInternal,
    notify: (kind, payload) => gateway.notify(kind, payload),
  })
  scheduler.addJob({
    id: 'wiki-ingest-precheck',
    name: '00-LLMWiki 待入库巡检（--precheck）',
    intervalMs: 7 * 24 * 60 * 60 * 1000,
    workspaceId: '02',
    agent: 'DSH',
    accessMode: 'read',
    prompt: '扫描 00-LLMWiki/LLM wiki/raw/提炼md/ 中待处理文档，生成 propose-only 知识提案摘要。',
    precheck: () => {
      const q = registry.precheckWikiQueue()
      return {
        shouldRun: Boolean(q.shouldWakeDsh),
        reason: q.reachable ? `pending=${q.pendingCount}` : 'wiki_raw_not_mounted',
      }
    },
  })

  const allowedOrigin = (req) => {
    const origin = req.headers.origin
    if (!origin) return null
    const reqHost = req.headers.host || `${host}:${port}`
    const allowed = new Set([
      `http://${reqHost}`,
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...(process.env.RAYA_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ])
    return allowed.has(origin) ? origin : false
  }

  const hasValidBearer = (req) => {
    const auth = String(req.headers.authorization || '')
    if (!auth.startsWith('Bearer ')) return false
    const provided = auth.slice(7).trim()
    if (provided.length !== apiToken.length) return false
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))
  }

  const hasValidCookie = (req) => {
    const raw = String(req.headers.cookie || '')
    if (!raw) return false
    for (const part of raw.split(';')) {
      const [k, ...rest] = part.trim().split('=')
      if (k === 'raya_session') {
        const provided = rest.join('=').trim()
        if (provided.length === apiToken.length && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))) {
          return true
        }
      }
    }
    return false
  }

  const isLoopbackRemote = (req) => {
    const addr = String(req.socket?.remoteAddress || '')
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
  }

  const json = (res, status, body, req = null) => {
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }
    const okOrigin = req ? allowedOrigin(req) : null
    if (okOrigin) {
      headers['access-control-allow-origin'] = okOrigin
      headers.vary = 'Origin'
    }
    res.writeHead(status, headers)
    res.end(JSON.stringify(body))
  }

  const readJsonBody = async (req) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw ? JSON.parse(raw) : {}
  }

  // Step 1: orch_* 统一错误映射（{ ok:false, code, error }，code 与 engine/CLI/MCP 完全一致）
  const orchErrorResponse = (res, err, req = null) => {
    if (err instanceof OrchestrationError) {
      return json(res, err.status || 400, { ok: false, code: err.code, error: err.message }, req)
    }
    return json(res, 500, { ok: false, code: 'orch_internal_error', error: String((err && err.message) || err) }, req)
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const pathname = url.pathname

    try {
      const originCheck = allowedOrigin(req)
      const authed = hasValidBearer(req) || hasValidCookie(req)
      if (originCheck === false && !authed) {
        return json(res, 403, { ok: false, code: 'forbidden_origin', error: '拒绝未授权的跨站 Origin 请求' })
      }
      // 非回环网卡访问（如 Tailscale/LAN 打开 /m）访问 /api/v6/*（除 /auth/session）必须带 Cookie 或 Bearer
      if (pathname.startsWith('/api/v6/') && pathname !== '/api/v6/auth/session' && !isLoopbackRemote(req) && !authed) {
        return json(res, 401, { ok: false, code: 'auth_required', error: '远程访问必须先通过 /api/v6/auth/session 解锁或携带 Bearer Token' }, req)
      }

      const detachedOrdinary=(id,byRun=false)=>{
        if(!id)return false
        const m=activeOrdinaryWatch(store.db,id,byRun)
        return !!m&&runtime.isOrdinaryPassive?.(m.sessionId)!==true
      }
      const unknownResponse=()=>json(res,409,{ok:false,code:'ORDINARY_NATIVE_CONNECTION_UNKNOWN',
        error:'连接中断 · 原生状态未知；未取消、未续发，请先核对原生回执。'},req)
      const freshClosed=()=>json(res,409,{ok:false,code:'FRESH_ISOLATED_RUN_ONLY',
        error:'这是一次性 Gemini 新会话实测票，不通过普通票接口续发、取消、验收或归档。'},req)
      if(req.method==='POST'){
        const isolatedSession=/^\/api\/v6\/sessions\/([^/]+)(?:\/|$)/.exec(pathname)
        const isolatedRun=/^\/api\/v6\/control-tower\/runs\/([^/]+)(?:\/|$)/.exec(pathname)
        const isolatedTask=/^\/api\/v6\/control-tower\/tasks\/([^/]+)(?:\/|$)/.exec(pathname)
        if(isolatedSession&&freshTrial({sessionId:decodeURIComponent(isolatedSession[1])})||
           isolatedRun&&freshTrial({runId:decodeURIComponent(isolatedRun[1])})||
           isolatedTask&&freshTrial({taskId:decodeURIComponent(isolatedTask[1])}))return freshClosed()
      }
      // A lost local observer does not establish a native failure or new-task authority.
      if(req.method==='POST'){
        const sm=/^\/api\/v6\/sessions\/([^/]+)(?:\/|$)/.exec(pathname)
        if(sm&&detachedOrdinary(decodeURIComponent(sm[1])))return unknownResponse()
      }
      if (req.method === 'OPTIONS') {
        const headers = {
          'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
          'access-control-allow-headers': 'content-type,authorization',
        }
        if (originCheck) {
          headers['access-control-allow-origin'] = originCheck
          headers.vary = 'Origin'
        }
        res.writeHead(204, headers)
        return res.end()
      }

      // 首页 UI（桌面四栏，与 /m 物理隔离）
      if (req.method === 'GET' && (pathname === '/' || pathname === '/v6' || pathname === '/index.html')) {
        const htmlPath = path.join(ROOT, 'public', 'index.html')
        if (!existsSync(htmlPath)) return json(res, 404, { error: 'public/index.html missing' }, req)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      // 顶部灵动岛生产 UI（/island，与桌面四栏及 /m 物理隔离）
      if (req.method === 'GET' && (pathname === '/island' || pathname === '/island.html')) {
        const htmlPath = path.join(ROOT, 'public', 'island.html')
        if (!existsSync(htmlPath)) return json(res, 404, { error: 'public/island.html missing' }, req)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      // 静态资源路由（支持子目录如 /assets/icons/antigravity.png，严格防路径穿越）
      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        const relAsset = pathname.slice('/assets/'.length)
        const assetsRoot = path.join(ROOT, 'public', 'assets')
        const assetPath = resolveWithin(assetsRoot, relAsset)
        if (!assetPath || !existsSync(assetPath)) return json(res, 404, { ok: false, error: 'asset not found' }, req)
        const ext = path.extname(assetPath).toLowerCase()
        const mime =
          ext === '.webp' ? 'image/webp'
            : ext === '.png' ? 'image/png'
              : ext === '.svg' ? 'image/svg+xml'
                : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                  : 'application/octet-stream'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=3600' })
        return res.end(readFileSync(assetPath))
      }

      // 移动轻页 /m（Tailscale / LAN 兜底，首屏换 HttpOnly Cookie，绝不长期把 Token 放 URL query）
      if (req.method === 'GET' && (pathname === '/m' || pathname === '/mobile' || pathname === '/mobile.html')) {
        const htmlPath = path.join(ROOT, 'public', 'mobile.html')
        if (!existsSync(htmlPath)) return json(res, 404, { error: 'public/mobile.html missing' }, req)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(readFileSync(htmlPath, 'utf8'))
      }

      // 移动端 Token 换取 HttpOnly; SameSite=Strict Cookie
      if (req.method === 'POST' && pathname === '/api/v6/auth/session') {
        const body = await readJsonBody(req)
        const provided = String(body.token || '').trim()
        if (provided.length !== apiToken.length || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiToken))) {
          return json(res, 401, { ok: false, code: 'invalid_token', error: 'Token 校验失败' }, req)
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `raya_session=${apiToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`,
        })
        return res.end(JSON.stringify({ ok: true }))
      }

      // 外部通道状态（飞书长连接 + /m 轻页绑定信息）
      if (req.method === 'GET' && pathname === '/api/v6/channels/status') {
        return json(
          res,
          200,
          {
            ok: true,
            feishu: feishu.status,
            mobile: { path: '/m', bindHost: host, port, remoteEnabled: host !== '127.0.0.1' && host !== 'localhost' },
          },
          req,
        )
      }

      // SSE 实时事件流
      if (req.method === 'GET' && pathname === '/api/v6/events') {
        const headers = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        }
        if (originCheck) {
          headers['access-control-allow-origin'] = originCheck
          headers.vary = 'Origin'
        }
        res.writeHead(200, headers)
        res.write(`event: realtime.connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      // 健康检查与能力探测
      if (req.method === 'GET' && pathname === '/api/v6/health') {
        return json(
          res,
          200,
          {
            ok: true,
            name: 'Raya',
            version: '1.1.0',
            port,
            sqlite: store.dbPath,
            recoveredSessions,
            recoveredOrchDispatches,
            agents: runtime.getAgentCatalog(),
            securityContract: SECURITY_CONTRACT,
          },
          req,
        )
      }

      // 实时 Agent 探活与能力位（Phase 1a + 1b，含 WorkBuddy 桌面 sidecar 实时探测）
      if (req.method === 'GET' && pathname === '/api/v6/agents/probe') {
        const agents = await runtime.probeAgentsAsync()
        return json(res, 200, { ok: true, at: new Date().toISOString(), agents }, req)
      }

      // Raya 3.0 三栏前端只读配套接口（零外部依赖）
      // 主力席位模型清单：只读本机配置，失败降级，绝不外呼网络
      if (req.method === 'GET' && pathname === '/api/v6/agents/models') {
        return json(res, 200, collectAgentModels(), req)
      }

      // workspace 安全浅层目录树（最多 2 层）+ 近期交付物 + folders 数组
      const filesMatch = /^\/api\/v6\/workspaces\/([^/]+)\/files$/.exec(pathname)
      if (req.method === 'GET' && filesMatch) {
        const wsId = decodeURIComponent(filesMatch[1])
        const ws = registry.listWorkspaces().find((w) => w.id === wsId)
        if (!ws) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        const root = path.resolve(ws.path)
        if (!existsSync(root) || !statSync(root).isDirectory()) {
          return json(res, 404, { ok: false, error: '工作区目录未挂载' }, req)
        }
        const tree = buildWorkspaceTree(root)
        const deliverablesDir = path.join(root, '03-deliverables')
        const deliverables = listDirSafe(deliverablesDir, 30)
          .filter((e) => !e.isDir)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 12)
          .map((e) => ({ name: e.name, path: `03-deliverables/${e.name}`, size: e.size, mtimeMs: e.mtimeMs }))
        const folders = tree.filter((e) => e.type === 'dir').map((e) => e.name)
        const rootDocs = tree.filter((e) => e.type === 'file' && ['BRIEF.md', 'WORKORDERS.md'].includes(e.name))
        return json(res, 200, {
          ok: true,
          workspaceId: wsId,
          root,
          tree,
          folders,
          rootDocs,
          deliverables,
        }, req)
      }

      // workspace 内文本文件只读预览（8KB 上限，严格防逃逸，二进制/超大优雅降级）
      const previewMatch = /^\/api\/v6\/workspaces\/([^/]+)\/file-preview$/.exec(pathname)
      if (req.method === 'GET' && previewMatch) {
        const wsId = decodeURIComponent(previewMatch[1])
        const ws = registry.listWorkspaces().find((w) => w.id === wsId)
        if (!ws) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        // 防御：绝对路径与 .. 段落统一视为逃逸；resolveWithin 再做前缀校验兜底
        const rel = String(url.searchParams.get('path') || '')
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸工作区' }, req)
        }
        const result = workspaceFilePreview(path.resolve(ws.path), rel)
        return json(res, result.status, result.body, req)
      }

      // 纯本地 T3 执行底座健康与映射席位状态
      if (req.method === 'GET' && pathname === '/api/v6/engine/t3/status') {
        const status = await runtime.getT3Status()
        return json(res, 200, { ok: true, at: new Date().toISOString(), ...status }, req)
      }

      // 纯本地 T3 作战室免密配对直达 URL（仅限 127.0.0.1:3773，供 Raya.app 原生双视图使用）
      if (req.method === 'GET' && pathname === '/api/v6/engine/t3/embed-url') {
        const status = await runtime.getT3Status()
        if (!status?.online) {
          return json(res, 200, { ok: true, online: false, url: null }, req)
        }
        try {
          const t3Bin = runtime.t3Bridge?.resolveT3Binary?.()
            || path.resolve(ROOT, '../20261211_t3_raya_bridge/node_modules/.bin/t3')
          const raw = execFileSync(t3Bin, ['auth', 'pairing', 'create', '--ttl', '24h', '--label', 'Raya.app local view', '--json'], {
            encoding: 'utf8',
            timeout: 6000,
          })
          const parsed = JSON.parse(raw)
          const cred = parsed?.credential
          const origin = status.origin || 'http://127.0.0.1:3773'
          const url = cred ? `${origin}/pair#token=${encodeURIComponent(cred)}` : `${origin}/`
          return json(res, 200, { ok: true, online: true, origin, url, expiresAt: parsed?.expiresAt || null }, req)
        } catch (err) {
          return json(res, 200, { ok: true, online: true, origin: status.origin || 'http://127.0.0.1:3773', url: `${status.origin || 'http://127.0.0.1:3773'}/`, warning: err.message }, req)
        }
      }

      // 截图/图片附件安全上传与回显（供 Raya 对话框 ⌘V 粘贴截图与所有 Agent 读取绝对路径）
      if (req.method === 'POST' && pathname === '/api/v6/attachments/upload') {
        const body = await readJsonBody(req)
        const dataUrl = String(body.dataUrl || '').trim()
        const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
        if (!m) return json(res, 400, { ok: false, error: '仅支持 PNG/JPEG/WEBP/GIF 图片' }, req)
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
        const buf = Buffer.from(m[2], 'base64')
        if (buf.length > 10 * 1024 * 1024) return json(res, 413, { ok: false, error: '单张截图不能超过 10MB' }, req)
        const attachDir = path.join(store.dataDir, 'attachments')
        mkdirSync(attachDir, { recursive: true })
        const name = `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`
        const absPath = path.join(attachDir, name)
        writeFileSync(absPath, buf)
        return json(res, 200, { ok: true, name, path: absPath, url: `/api/v6/attachments/${name}`, size: buf.length }, req)
      }
      const attachGet = /^\/api\/v6\/attachments\/([a-zA-Z0-9._-]+)$/.exec(pathname)
      if (req.method === 'GET' && attachGet) {
        const safeName = attachGet[1]
        const attachDir = path.join(store.dataDir, 'attachments')
        const absPath = resolveWithin(attachDir, safeName)
        if (!absPath || !existsSync(absPath)) return json(res, 404, { ok: false, error: '附件不存在' }, req)
        const ext = path.extname(safeName).toLowerCase()
        const mime = ext === '.jpg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=3600' })
        res.end(readFileSync(absPath))
        return
      }

      // 本机交付物安全直达：打开预览（open）或在 Finder 中高亮定位（open -R）
      if (req.method === 'POST' && (pathname === '/api/v6/fs/open' || pathname === '/api/v6/fs/reveal')) {
        const body = await readJsonBody(req)
        const docsRoot = path.resolve(registry.docsRoot || path.join(os.homedir(), 'Documents'))
        let rawPath = String(body.path || '').trim()
        if (rawPath.startsWith('file://')) {
          try {
            rawPath = decodeURIComponent(new URL(rawPath).pathname)
          } catch {
            rawPath = rawPath.replace(/^file:\/\//, '')
          }
        }
        rawPath = rawPath.replace(/#.*$/, '')
        let resolved = ''
        if (rawPath && path.isAbsolute(rawPath)) {
          resolved = path.resolve(rawPath)
        } else if (body.workspaceId && (body.relativePath || rawPath)) {
          const ws = registry.listWorkspaces().find((w) => w.id === String(body.workspaceId))
          if (ws && ws.path) {
            resolved = path.resolve(ws.path, String(body.relativePath || rawPath))
          }
        }
        const allowedLessonsMd = path.resolve(store.dataDir || dataDir, 'wall-lessons.md')
        const isInsideDocsRoot = resolved && (resolved.startsWith(`${docsRoot}${path.sep}`) || resolved === docsRoot)
        const isAllowedLessonsMd = resolved && resolved === allowedLessonsMd
        if (!resolved || (!isInsideDocsRoot && !isAllowedLessonsMd)) {
          return json(res, 403, { ok: false, error: '仅允许打开工作区根目录内的本地文件' }, req)
        }
        if (!existsSync(resolved)) {
          return json(res, 404, { ok: false, error: `文件不存在：${path.basename(resolved)}` }, req)
        }
        const openArgs = pathname.endsWith('/reveal') ? ['-R', resolved] : [resolved]
        const child = spawn('open', openArgs, { detached: true, stdio: 'ignore' })
        child.unref()
        return json(res, 200, { ok: true, action: pathname.endsWith('/reveal') ? 'reveal' : 'open', path: resolved }, req)
      }

      // 1. 列出 02~11 工作区（使用轻量 listSessionsSummary，彻底消除 N+1 查询）
      if (req.method === 'GET' && pathname === '/api/v6/workspaces') {
        const allSessions = store.listSessionsSummary()
        const pendingApprovals = store.listPendingApprovals()
        const workspaces = registry.listWorkspaces().map((w) => {
          const wsSessions = allSessions.filter((s) => s.workspaceId === w.id)
          const needsYouCount = pendingApprovals.filter((a) => a.workspace_id === w.id).length
          const runningCount = wsSessions.filter((s) => s.state.phase === 'running' || s.state.phase === 'starting').length
          const writeHolder = wsSessions.find(
            (s) => s.accessMode === 'write' && (s.state.phase === 'running' || s.state.phase === 'starting'),
          )
          return {
            ...w,
            sessionCount: wsSessions.length,
            runningCount,
            needsYouCount,
            writeLockedBy: writeHolder ? writeHolder.id : null,
          }
        })
        return json(res, 200, { ok: true, workspaces, agents: runtime.getAgentCatalog() }, req)
      }

      // 2. 获取单个工作区完整上下文 + 其名下所有会话
      const wsMatch = /^\/api\/v6\/workspaces\/([^/]+)\/context$/.exec(pathname)
      if (req.method === 'GET' && wsMatch) {
        const wsId = decodeURIComponent(wsMatch[1])
        const context = registry.getWorkspaceContext(wsId)
        if (!context) return json(res, 404, { ok: false, error: '工作区不存在' }, req)
        const catalog = new Map(runtime.getAgentCatalog().map((a) => [a.id, a]))
        const sessions = store.listSessions(wsId).map((s) => {
          const prof = catalog.get(s.agent) || { acceptsProactiveInput: true }
          return { ...s, capabilities: capabilitiesFor(s.state, prof) }
        })
        return json(res, 200, { ok: true, workspace: context, sessions }, req)
      }

      // 3. 在指定工作区内创建新并行会话（支持 read/write 租约校验 + 可选 T3 引擎与受控 runtimeMode）
      if (req.method === 'POST' && pathname === '/api/v6/sessions') {
        const body = await readJsonBody(req)
        const workspaceId = String(body.workspaceId || '02')
        const agent = String(body.agent || 'DSH')
        const accessMode = body.accessMode === 'write' ? 'write' : 'read'
        const engine = body.engine === 't3' ? 't3' : 'native'
        const runtimeMode = body.runtimeMode ? String(body.runtimeMode) : null
        const title = String(body.title || `#S-新任务 (${agent})`).slice(0, 80)
        if (accessMode === 'write' && body.prompt && String(body.prompt).trim()) {
          const holder = findManualWriteConflict(workspaceId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请等待结束、改用只读会话或走 worktree`,
              },
              req,
            )
          }
        }
        const id = `sess-${workspaceId}-${Date.now().toString(36)}`
        const wsMeta = registry.getWorkspaceContext(workspaceId)
        const model = body.model ? String(body.model).trim() : null
        store.createSession({
          id,
          workspaceId,
          agent,
          title,
          accessMode,
          engine,
          sourceCwd: wsMeta && wsMeta.path ? wsMeta.path : '',
          state: createInitialSessionState(),
        })
        broadcast('conversation.listChanged', { workspaceId, sessionId: id })
        if (body.prompt && String(body.prompt).trim()) {
          store.addMessage({ sessionId: id, role: 'user', who: 'Owner', content: String(body.prompt).trim() })
          startTurn(id, String(body.prompt).trim(), { mode: 'new-session', engine, runtimeMode, model })
        }
        return json(res, 200, { ok: true, session: store.getSession(id) }, req)
      }

      // 4. 向会话发送消息（严格返回三态准入回执：started | queued | noturn）
      const sendMatch = /^\/api\/v6\/sessions\/([^/]+)\/send$/.exec(pathname)
      if (req.method === 'POST' && sendMatch) {
        const sessionId = decodeURIComponent(sendMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        if (receiptFlowJournal.ordinaryTechnicalSession(sessionId)) return json(res,409,{ok:false,
          code:'ORDINARY_TECH_REVIEW_SCOPED_REWORK_ONLY',error:'受控技术验收续做须绑定当前退回；未发送。'},req)
        const body = await readJsonBody(req)
        const mode = body.mode === 'steer' ? 'steer' : 'queue'
        const v = validateQueueItem(body.text, store.listQueued(sessionId))
        if (!v.ok) return json(res, v.code === 'queueFull' || v.code === 'queueTooLarge' ? 409 : 400, v, req)

        const prof = runtime.getAgentCatalog().find((a) => a.id === sess.agent) || {
          acceptsProactiveInput: true,
          nativeSteer: false,
        }
        const receipt = computeCommandAdmission(sess.state, {
          mode,
          acceptsProactiveInput: prof.acceptsProactiveInput,
          nativeSteer: prof.nativeSteer,
        })
        if (!receipt.accepted) return json(res, 409, { ok: false, ...receipt }, req)

        if (receipt.admission === ADMISSION.STARTED) {
          if (sess.accessMode === 'write') {
            const holder = findManualWriteConflict(sess.workspaceId, sessionId)
            if (holder) {
              return json(
                res,
                409,
                {
                  ok: false,
                  code: 'workspace_write_locked',
                  holderSessionId: holder.id,
                  error: `工作区 ${sess.workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中`,
                },
                req,
              )
            }
          }
          const model = body.model ? String(body.model).trim() : null
          store.addMessage({ sessionId, role: 'user', who: 'Owner（直接下发）', content: v.text })
          startTurn(sessionId, v.text, { mode: 'direct', model })
        } else if (receipt.admission === ADMISSION.QUEUED) {
          store.enqueue({ sessionId, text: v.text, mode: 'queue' })
          store.addMessage({ sessionId, role: 'user', who: 'Owner（已入队 · 等本回合结束自动执行）', content: v.text })
          broadcast('session.queueChanged', { sessionId, queue: store.listQueued(sessionId) })
        } else if (receipt.admission === ADMISSION.NO_TURN) {
          if (receipt.steerStrategy === 'native_steer') {
            const steered = await runtime.nativeSteer(sessionId, v.text)
            if (steered && steered.ok && steered.steered) {
              store.addMessage({ sessionId, role: 'user', who: 'Owner（原生 Steer 插话 · 未中断当前轮）', content: v.text })
              return json(res, 200, { ok: true, receipt: { ...receipt, steered: true } }, req)
            }
          }
          await runtime.abort(sessionId)
          store.clearActiveProcess(sessionId)
          store.addMessage({
            sessionId,
            role: 'user',
            who: 'Owner（中止当前轮并重派）',
            content: v.text,
          })
          const steerModel = body.model ? String(body.model).trim() : null
          startTurn(sessionId, v.text, { mode: 'steer', model: steerModel })
        }
        return json(res, 200, { ok: true, receipt }, req)
      }

      // 5. 取消正在运行的会话
      const cancelMatch = /^\/api\/v6\/sessions\/([^/]+)\/cancel$/.exec(pathname)
      if (req.method === 'POST' && cancelMatch) {
        const sessionId = decodeURIComponent(cancelMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        const ordinaryCancel=runtime.ordinaryNativeStop?.(sessionId)
        if(ordinaryCancel!=null){
          const ok=await ordinaryCancel
          return ok?json(res,200,{ok:true,state:store.getSession(sessionId)?.state}):
            json(res,409,{ok:false,code:'ORDINARY_NATIVE_STOP_UNCONFIRMED',error:'原会话尚未确认停止，未标为已取消。'})
        }
        rejectSessionPermissionWaiters(sessionId, 'cancelled_by_user')
        const scopedNative = runtime.ownsScopedLocalNativeProcess?.(sessionId) === true
        const stopped = await runtime.abort(sessionId)
        const afterStop = scopedNative ? store.getSession(sessionId) : sess
        if (scopedNative && (stopped !== true || !afterStop || !['starting','running'].includes(afterStop.state.phase))) {
          return json(res,409,{ok:false,code:'NATIVE_STOP_UNCONFIRMED_OR_ALREADY_SETTLED',
            error:'尚未核实原生停止或原回合已结束；不覆盖真实终态。'},req)
        }
        store.clearActiveProcess(sessionId)
        const { state: sIdle, ignored } = reduceSessionEvent(afterStop.state, { type: 'TURN_CANCELLED' })
        if (ignored) return json(res, 409, { ok: false, error: '当前会话未在运行中，无需取消' }, req)
        store.updateSessionState(sessionId, sIdle, { liveStep: '已被人工取消（空闲）' })
        settleControlTowerTurn(sessionId, { type: 'cancelled', summary: '已被人工取消' })
        store.addMessage({ sessionId, role: 'system', who: 'System', content: '⏹ 已按你的指令中止当前回合。' })
        broadcast('session.stateChanged', { sessionId, state: sIdle })
        return json(res, 200, { ok: true, state: sIdle }, req)
      }

      // 5.5 Checkpoint 回退钩子（通过 T3 纯本地底座回退指定检查点）
      const revertMatch = /^\/api\/v6\/sessions\/([^/]+)\/revert$/.exec(pathname)
      if (req.method === 'POST' && revertMatch) {
        const sessionId = decodeURIComponent(revertMatch[1])
        const sess = store.getSession(sessionId)
        if (!sess) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        if (!sess.t3ThreadId) {
          return json(res, 409, { ok: false, code: 'not_t3_session', error: '该会话未绑定 T3 线程，不支持 Checkpoint 回退' }, req)
        }
        const body = await readJsonBody(req)
        const checkpointId = String(body.checkpointId || '').trim()
        if (!checkpointId) {
          return json(res, 400, { ok: false, error: '缺少 checkpointId 参数' }, req)
        }
        const result = await runtime.revertCheckpoint({
          threadId: sess.t3ThreadId,
          checkpointId,
          scopeId: body.scopeId || null,
          restoreFiles: body.restoreFiles !== false,
        })
        store.addMessage({
          sessionId,
          role: 'system',
          who: 'T3 Checkpoint',
          content: `⏪ 已回退至检查点 \`${checkpointId}\`（thread: \`${sess.t3ThreadId}\`）。`,
        })
        broadcast('session.reverted', { sessionId, threadId: sess.t3ThreadId, checkpointId })
        return json(res, 200, { ok: true, sessionId, threadId: sess.t3ThreadId, checkpointId, result }, req)
      }

      // 6. 指向式交接（写租约安全转移 + 打包源会话结论 + 原子落盘 WORKORDERS.md 第 1 行 + 拉起目标新线程）
      const handoffMatch = /^\/api\/v6\/sessions\/([^/]+)\/handoff$/.exec(pathname)
      if (req.method === 'POST' && handoffMatch) {
        const srcId = decodeURIComponent(handoffMatch[1])
        const src = store.getSession(srcId)
        if (!src) return json(res, 404, { ok: false, error: '源会话不存在' }, req)
        if (receiptFlowJournal.ordinaryTechnicalSession(srcId)) return json(res,409,{ok:false,
          code:'ORDINARY_TECH_REVIEW_SCOPED_REWORK_ONLY',error:'不能用普通交接替代本票受控返工；未发送。'},req)
        const body = await readJsonBody(req)
        const targetAgent = String(body.targetAgent || '').trim()
        if (!targetAgent) return json(res, 400, { ok: false, error: '必须明确指定目标 targetAgent' }, req)
        const targetAccessMode = body.accessMode === 'write' ? 'write' : 'read'
        const instruction = String(body.instruction || '').trim() || `请承接 ${src.agent}（${src.title}）的产出继续推进。`
        const keepSourceRunning = body.keepSourceRunning !== false
        const writeWorkorder = body.writeWorkorder !== false

        // 写租约检查：若目标需要写权限，且保活源会话或其他会话占用写租约，则显式 409 拒收
        if (targetAccessMode === 'write') {
          const holder = findManualWriteConflict(src.workspaceId, keepSourceRunning ? null : srcId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${src.workspaceId} 写租约正被 ${holder.id}（${holder.agent}）占用；请设 keepSourceRunning:false 移交写租约或降级只读`,
              },
              req,
            )
          }
        }

        let woResult = null
        if (writeWorkorder) {
          woResult = registry.prependWorkorder(src.workspaceId, {
            agent: `${src.agent}→${targetAgent}`,
            status: 'DOING',
            task: `指向式交接：${instruction.slice(0, 70)}`,
            outputPath: `session:${srcId}`,
            openLoop: `等待 ${targetAgent} 承接闭环`,
          })
        }

        if (!keepSourceRunning) {
          rejectSessionPermissionWaiters(srcId, 'handed_off')
          await runtime.abort(srcId)
          store.clearActiveProcess(srcId)
          const { state: sIdle } = reduceSessionEvent(src.state, { type: 'RESET_TO_IDLE' })
          store.updateSessionState(srcId, sIdle, { liveStep: `已交接给 ${targetAgent} 并释放租约` })
          settleControlTowerTurn(srcId, { type: 'cancelled', summary: `已交接给 ${targetAgent}` })
        }

        const lastAgentMsg = [...(src.messages || [])].reverse().find((m) => m.role === 'agent')
        const handoffPrompt = [
          `【跨 Agent 定向交接：${src.agent} → ${targetAgent}】`,
          `交接指令：${instruction}`,
          lastAgentMsg ? `上一棒结论摘要：\n${String(lastAgentMsg.content || '').slice(0, 800)}` : null,
          `约束：工作区 ${src.workspaceId}，本次权限 ${targetAccessMode}，知识写回仅限 propose-only。`,
        ]
          .filter(Boolean)
          .join('\n\n')

        const targetId = `sess-${src.workspaceId}-ho-${Date.now().toString(36)}`
        const targetSess = store.createSession({
          id: targetId,
          workspaceId: src.workspaceId,
          agent: targetAgent,
          accessMode: targetAccessMode,
          title: `#Handoff 承接 ${src.agent} 交接`,
          state: createInitialSessionState(),
        })
        store.addMessage({
          sessionId: targetId,
          role: 'system',
          who: `指向式交接 (${src.agent} → ${targetAgent})`,
          content: `📦 交接指令：${instruction}\n🔐 目标权限：${targetAccessMode}\n${woResult && woResult.ok ? '✅ 已自动原子写入 WORKORDERS.md 第 1 行' : 'ℹ️ 当前未写入磁盘工单（工作区未挂载或已关闭写入）'}`,
        })
        broadcast('conversation.listChanged', { workspaceId: src.workspaceId, sessionId: targetId })
        startTurn(targetId, handoffPrompt, { mode: `handoff-from-${src.agent}` })
        return json(res, 200, { ok: true, targetSession: targetSess, workorder: woResult }, req)
      }

      // 7. Decision Gate 审批决策（强制走 trust.mjs ≥4 字理由校验）
      const apMatch = /^\/api\/v6\/approvals\/([^/]+)\/decide$/.exec(pathname)
      if (req.method === 'POST' && apMatch) {
        const apId = decodeURIComponent(apMatch[1])
        const ap = store.getApproval(apId)
        if (!ap) return json(res, 404, { ok: false, error: '审批单不存在' })
        const body = await readJsonBody(req)
        const check = validateApprovalDecision(body)
        if (!check.ok) return json(res, 400, check)
        if(ap.kind==='readonly_review'){
          const result=decidePostflight(apId,check)
          return json(res,result.status,result,req)
        }
        if(ap.kind==='approval'&&localReceipts?.ownsSession(ap.session_id)&&
           !localReceipts.liveApproval(ap,pendingPermissionWaiters.get(apId)))
          return json(res,409,{ok:false,code:'LOCAL_RECEIPT_APPROVAL_NOT_LIVE',
            error:'这一轮已不在等待该审批。没有改动审批记录，也没有恢复或重派任务。'},req)


        // Step 1: decision_gate 走协同引擎（首次决议锁定 + 任务恢复/失败联动唤醒）
        if (ap.kind === 'decision_gate') {
          try {
            const result = await orchEngine.resolveGate({
              approvalId: apId,
              decision: check.decision,
              reason: check.reason,
            })
            return json(
              res,
              200,
              {
                ok: true,
                orch: true,
                approval: result.approval,
                task: result.task,
                dispatch: result.dispatch,
              },
              req,
            )
          } catch (err) {
            return orchErrorResponse(res, err, req)
          }
        }

        const decided = store.decideApproval(apId, { decision: check.decision, reason: check.reason })
        const waiter = pendingPermissionWaiters.get(apId)
        const sess = store.getSession(ap.session_id)
        if (waiter) {
          pendingPermissionWaiters.delete(apId)
          if (sess) {
            const { state: sResumed } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
            store.updateSessionState(sess.id, sResumed, {
              liveStep: check.decision === 'approve' ? '审批已通过 · 继续执行工具调用...' : `审批已拒绝（${check.reason}）· 已通知 Agent`,
            })
            store.addMessage({
              sessionId: sess.id,
              role: 'system',
              who: 'Decision Gate · L1 实时拦截',
              content:
                check.decision === 'approve'
                  ? `✅ 人工已批准（恢复挂起工具）：${ap.title}`
                  : `⛔ 人工已拒绝（理由：${check.reason}），已向 ACP 返回拒绝并落盘 decisions.jsonl。`,
            })
            broadcast('session.stateChanged', { sessionId: sess.id, state: sResumed })
          }
          waiter.resolve({ approved: check.decision === 'approve', reason: check.reason })
        } else if (sess) {
          const { state: s1 } = reduceSessionEvent(sess.state, { type: 'RESOLVE_ACTION', kind: ap.kind })
          const { state: s2 } = reduceSessionEvent(s1, { type: 'RESET_TO_IDLE' })
          store.updateSessionState(sess.id, s2, {
            liveStep: check.decision === 'approve' ? '审批已通过 · 空闲' : `审批已拒绝（${check.reason}）`,
          })
          store.addMessage({
            sessionId: sess.id,
            role: 'system',
            who: 'Decision Gate · decisions.jsonl',
            content: check.decision === 'approve' ? `✅ 人工已批准：${ap.title}` : `⛔ 人工已拒绝（理由：${check.reason}），已落盘 decisions.jsonl。`,
          })
          broadcast('session.stateChanged', { sessionId: sess.id, state: s2 })
        }
        return json(res, 200, { ok: true, approval: decided, resumedLiveTurn: Boolean(waiter) }, req)
      }

      // 8. Orca --precheck 思路：先检查 00-LLMWiki 待入库队列
      if (req.method === 'GET' && pathname === '/api/v6/wiki/precheck') {
        return json(res, 200, { ok: true, ...registry.precheckWikiQueue() }, req)
      }

      // 9. 00-LLMWiki 知识图谱（实时扫描 wiki/ 与 proposals/ 及 [[双链]]）、只读全文与 propose-only 提案写回
      if (req.method === 'GET' && pathname === '/api/v6/wiki/graph') {
        return json(res, 200, buildWikiGraph({ docsRoot: registry.docsRoot, wikiBaseDir }), req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/wiki/page') {
        const rel = String(url.searchParams.get('path') || '').trim()
        if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸 Wiki 目录' }, req)
        }
        const effectiveWikiRoot = ontothinkBridge.wikiRoot || path.join(os.homedir(), 'Documents', '00-LLMWiki', 'LLM wiki', 'wiki')
        const target = resolveWithin(effectiveWikiRoot, rel)
        if (!target) {
          return json(res, 403, { ok: false, code: 'path_escape', error: '路径不可逃逸 Wiki 目录' }, req)
        }
        let st
        try {
          st = statSync(target)
        } catch {
          return json(res, 404, { ok: false, code: 'not_found', error: 'Wiki 页面不存在' }, req)
        }
        if (!st.isFile()) {
          return json(res, 400, { ok: false, code: 'not_a_file', error: '目标不是文件' }, req)
        }
        try {
          if (!isPathInside(realpathSync(path.resolve(effectiveWikiRoot)), realpathSync(target))) {
            return json(res, 403, { ok: false, code: 'path_escape', error: '符号链接指向 Wiki 目录之外' }, req)
          }
        } catch {
          return json(res, 404, { ok: false, code: 'not_found', error: 'Wiki 页面不可读' }, req)
        }
        const WIKI_PAGE_MAX_BYTES = 32 * 1024
        const readLen = Math.min(st.size, WIKI_PAGE_MAX_BYTES)
        const buf = Buffer.alloc(readLen)
        let fd
        try {
          fd = openSync(target, 'r')
          if (readLen > 0) readSync(fd, buf, 0, readLen, 0)
        } finally {
          if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
        }
        const content = buf.toString('utf8')
        const h1 = /^#\s+(.+)$/m.exec(content)
        const title = h1 ? h1[1].trim() : path.basename(target, path.extname(target))
        return json(res, 200, {
          ok: true,
          path: rel,
          title,
          content,
          size: st.size,
          truncated: st.size > WIKI_PAGE_MAX_BYTES,
        }, req)
      }

      if (req.method === 'POST' && pathname === '/api/v6/wiki/propose') {
        const body = await readJsonBody(req)
        const result = writeWikiProposal({
          docsRoot: registry.docsRoot,
          proposalsDir: body.proposalsDir || proposalsDir,
          workspaceId: String(body.workspaceId || '02'),
          sessionId: String(body.sessionId || ''),
          agent: String(body.agent || 'Raya'),
          title: body.title,
          summary: body.summary,
          evidence: body.evidence,
          targetPage: body.targetPage,
        })
        const status = result.ok ? 200 : result.code === 'propose_only_violation' ? 403 : 400
        return json(res, status, result, req)
      }

      // 10. 轻量定时巡检列表与手动触发（含 --precheck 零消耗跳过）
      if (req.method === 'GET' && pathname === '/api/v6/schedules') {
        return json(res, 200, { ok: true, jobs: scheduler.listJobs() }, req)
      }
      const schedRunMatch = /^\/api\/v6\/schedules\/([^/]+)\/run$/.exec(pathname)
      if (req.method === 'POST' && schedRunMatch) {
        const jobId = decodeURIComponent(schedRunMatch[1])
        const result = await scheduler.runJobNow(jobId)
        return json(res, result.ok ? 200 : 404, result, req)
      }

      // 11. 个人首页总管层（/api/v6/home/*：高信噪比总览、双闭环对话、日历原地重排、外部任务桥、已阅持久化）
      if (req.method === 'GET' && pathname === '/api/v6/home/overview') {
        return json(res, 200, await homeSteward.getOverview(), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/chat') {
        const body = await readJsonBody(req)
        const result = await homeSteward.handleHomeChat({ text: body.text, targetAgent: body.targetAgent || null })
        return json(res, result.ok ? 200 : 400, result, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/read-ack') {
        const body = await readJsonBody(req)
        if (!body.workspaceId) return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        const ack = store.ackWorkspaceRead(body.workspaceId)
        return json(res, 200, { ok: true, ...ack }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/home/calendar') {
        return json(res, 200, homeSteward.getCalendar(), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/calendar/apply-plan') {
        const body = await readJsonBody(req)
        const result = homeSteward.applyCalendarPlan(body.changes)
        return json(res, result.ok ? 200 : 400, result, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/home/todos') {
        return json(res, 200, { ok: true, todos: store.listPersonalTodos() }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/todos') {
        const body = await readJsonBody(req)
        if (!body.title || !String(body.title).trim()) return json(res, 400, { ok: false, error: '待办 title 不能为空' }, req)
        const todo = store.upsertPersonalTodo(body)
        return json(res, 200, { ok: true, todo }, req)
      }
      const todoPatchMatch = /^\/api\/v6\/home\/todos\/([^/]+)$/.exec(pathname)
      if ((req.method === 'PATCH' || req.method === 'POST') && todoPatchMatch) {
        const todoId = decodeURIComponent(todoPatchMatch[1])
        const body = await readJsonBody(req)
        const todo = store.patchPersonalTodo(todoId, body)
        if (!todo) return json(res, 404, { ok: false, error: '待办不存在' }, req)
        return json(res, 200, { ok: true, todo }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/home/sync') {
        const syncRes = homeSteward.syncExternalBridgeBridge()
        const overview = await homeSteward.getOverview()
        return json(res, 200, { ok: true, sync: syncRes, overview }, req)
      }

      // 12. Step 1: 本机真实历史会话吸纳与手动归位
      if (req.method === 'POST' && pathname === '/api/v6/sessions/import') {
        const body = await readJsonBody(req)
        const result = sessionImporter.importAll({ limitPerSource: Number(body.limitPerSource || 30) })
        broadcast('conversation.listChanged', { imported: result.imported, updated: result.updated })
        return json(res, 200, result, req)
      }
      const assignWsMatch = /^\/api\/v6\/sessions\/([^/]+)\/assign-workspace$/.exec(pathname)
      if (req.method === 'POST' && assignWsMatch) {
        const sessionId = decodeURIComponent(assignWsMatch[1])
        const body = await readJsonBody(req)
        if (!body.workspaceId) return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        const updated = store.assignSessionWorkspace(sessionId, String(body.workspaceId))
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const timelineMatch = /^\/api\/v6\/sessions\/([^/]+)\/timeline$/.exec(pathname)
      if (req.method === 'GET' && timelineMatch) {
        const sessionId = decodeURIComponent(timelineMatch[1])
        const timeline = store.getSessionTimeline(sessionId)
        if (!timeline) return json(res, 404, { ok: false, error: '会话不存在' }, req)

        // 融合本机 gemini-app-run（反重力经 MCP 派发给 Gemini.app）的真实任务轨迹：按当前会话 transcript 精准归属，绝不跨会话串线
        const ws = registry.listWorkspaces().find((w) => w.id === timeline.workspaceId) || null
        const wsPathNorm = ws && ws.path ? String(ws.path).replace(/\/+$/, '') : ''
        const sessObj = store.getSession(sessionId)
        const geminiTasksStateDir = process.env.GEMINI_APP_RUN_STATE_DIR
          ? path.join(process.env.GEMINI_APP_RUN_STATE_DIR, 'tasks')
          : '/tmp/gemini-app-run-state/tasks'
        if (
          wsPathNorm &&
          String(timeline.agent || '').toLowerCase() === 'antigravity' &&
          sessObj &&
          (sessObj.externalSid || sessObj.cliExternalSid) &&
          existsSync(geminiTasksStateDir)
        ) {
          try {
            const candidateSids = Array.from(
              new Set([sessObj.externalSid, sessObj.cliExternalSid].map((v) => String(v || '').trim()).filter(Boolean)),
            )
            const transcriptPaths = []
            for (const sid of candidateSids) {
              transcriptPaths.push(
                path.join(os.homedir(), '.gemini', 'antigravity', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'),
                path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl'),
              )
            }
            const attributedTaskIds = new Set()
            const extractTaskIdsFromValue = (val) => {
              if (val === null || val === undefined) return
              if (typeof val === 'string') {
                for (const m of val.matchAll(/\.gemini-task\/([A-Za-z0-9._-]+)(?:\/|$|\s|"|')/g)) {
                  if (m[1]) attributedTaskIds.add(m[1])
                }
                for (const m of val.matchAll(/"(?:task_id|taskId)"\s*:\s*"([^"]+)"/g)) {
                  if (m[1]) attributedTaskIds.add(m[1].trim())
                }
                return
              }
              if (Array.isArray(val)) {
                for (const item of val) extractTaskIdsFromValue(item)
                return
              }
              if (typeof val === 'object') {
                for (const [k, v] of Object.entries(val)) {
                  if ((k === 'task_id' || k === 'taskId') && typeof v === 'string' && v.trim()) {
                    attributedTaskIds.add(v.trim())
                  } else {
                    extractTaskIdsFromValue(v)
                  }
                }
              }
            }
            for (const tPath of transcriptPaths) {
              if (!existsSync(tPath)) continue
              const rawLines = readFileSync(tPath, 'utf8').split(/\r?\n/)
              for (const line of rawLines) {
                const trimmed = line.trim()
                if (!trimmed) continue
                let entry = null
                try {
                  entry = JSON.parse(trimmed)
                } catch {
                  continue
                }
                if (!entry || typeof entry !== 'object') continue
                const entryType = String(entry.type || entry.kind || entry.event || '').toUpperCase()
                const role = String(entry.role || entry.author || '').toLowerCase()
                if (role === 'user' || role === 'human' || ['USER_INPUT', 'USER', 'USER_MESSAGE', 'HUMAN'].includes(entryType)) {
                  continue
                }
                const toolName = String(
                  entry.tool_name ||
                    entry.toolName ||
                    entry.name ||
                    entry.tool_call?.name ||
                    entry.toolCall?.name ||
                    entry.functionCall?.name ||
                    entry.functionResponse?.name ||
                    '',
                ).toLowerCase()
                const isToolEntry =
                  entryType.includes('TOOL') ||
                  entryType.includes('FUNCTION') ||
                  toolName.includes('gemini-app-run') ||
                  toolName.includes('gemini_app_run') ||
                  Boolean(
                    entry.tool_call ||
                      entry.toolCall ||
                      entry.tool_result ||
                      entry.toolResult ||
                      entry.functionCall ||
                      entry.functionResponse,
                  )
                if (!isToolEntry) continue
                extractTaskIdsFromValue(entry)
              }
            }
            const seenIds = new Set(timeline.events.map((e) => e.id))
            const files = readdirSync(geminiTasksStateDir)
              .filter((f) => f.endsWith('.json'))
              .sort()
              .reverse()
            const externalEvents = []
            for (const f of files) {
              try {
                const raw = JSON.parse(readFileSync(path.join(geminiTasksStateDir, f), 'utf8'))
                const taskDir = String(raw.dir || raw.mount_dir || '').replace(/\/+$/, '')
                if (!taskDir || (taskDir !== wsPathNorm && !taskDir.startsWith(`${wsPathNorm}/`))) continue
                const tid = String(raw.task_id || '').trim()
                // 精准归属：仅当本会话 transcript 的工具调用/结果条目中真实出现过该 task_id 或 .gemini-task/<id>/ 路径时才挂到本会话时间线
                if (!tid || !attributedTaskIds.has(tid)) continue
                const evId = `gemini-dock-${raw.task_id || f.replace(/\.json$/, '')}`
                if (seenIds.has(evId)) continue
                seenIds.add(evId)
                let title = String(raw.conv_title || '').trim()
                if (!title && raw.brief_copy && existsSync(raw.brief_copy)) {
                  const firstLine = readFileSync(raw.brief_copy, 'utf8')
                    .split('\n')
                    .find((l) => l.trim().startsWith('#'))
                  if (firstLine) {
                    title = firstLine
                      .replace(/^#+\s*/, '')
                      .replace(/^(深度调研)?任务书[：:]\s*/, '')
                      .trim()
                      .slice(0, 64)
                  }
                }
                if (!title) title = `Gemini 派单 · ${raw.task_id || f.slice(0, 15)}`
                const rawSt = String(raw.status || raw.app_state || 'running').toLowerCase()
                const status =
                  rawSt === 'done'
                    ? 'replied'
                    : rawSt === 'running' || rawSt === 'queued'
                      ? 'running'
                      : 'failed'
                let summary = ''
                if (status === 'replied' && raw.result_path && existsSync(raw.result_path)) {
                  summary = readFileSync(raw.result_path, 'utf8')
                    .replace(/^#+\s*/gm, '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 220)
                } else if (status === 'failed') {
                  summary = String(raw.error || raw.reason || raw.exit_reason || '任务未送达或执行失败').slice(0, 220)
                } else {
                  summary = '正在 Gemini.app 后台执行中...'
                }
                const ts = raw.started_at || raw.created_at || raw.app_checked_at || new Date().toISOString()
                externalEvents.push({
                  id: evId,
                  taskId: raw.task_id || null,
                  dispatchId: evId,
                  kind: status === 'failed' ? 'error' : status === 'replied' ? 'reply' : 'dispatch',
                  direction: 'outgoing',
                  fromAgent: 'Antigravity',
                  toAgent: 'Gemini',
                  childSessionId: raw.conv_id || null,
                  status,
                  title,
                  spec: String(raw.prompt || '').slice(0, 260),
                  summary,
                  files: raw.result_path ? [raw.result_path] : [],
                  writeScope: 'write',
                  timestamp: ts,
                  finishedAt: raw.finished_at || raw.app_checked_at || null,
                  anchorMsgId: null,
                })
              } catch { /* ignore single bad json */ }
            }
            if (externalEvents.length > 0) {
              timeline.events = [...timeline.events, ...externalEvents.slice(0, 12)].sort((a, b) =>
                String(a.timestamp || '').localeCompare(String(b.timestamp || '')),
              )
              timeline.stats = {
                total: timeline.events.length,
                running: timeline.events.filter((e) => e.status === 'running').length,
                replied: timeline.events.filter((e) => e.status === 'replied' || e.status === 'delivered').length,
                failed: timeline.events.filter((e) => e.status === 'failed').length,
              }
            }
          } catch { /* ignore external timeline read errors */ }
        }

        return json(res, 200, { ok: true, ...timeline }, req)
      }
      const pinMatch = /^\/api\/v6\/sessions\/([^/]+)\/pin$/.exec(pathname)
      if (req.method === 'POST' && pinMatch) {
        const sessionId = decodeURIComponent(pinMatch[1])
        const body = await readJsonBody(req)
        const updated = store.pinSession(sessionId, body.pinned !== false)
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId, pinned: updated.pinned })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const hideMatch = /^\/api\/v6\/sessions\/([^/]+)\/hide$/.exec(pathname)
      if (req.method === 'POST' && hideMatch) {
        const sessionId = decodeURIComponent(hideMatch[1])
        const body = await readJsonBody(req)
        const updated = store.hideSession(sessionId, {
          reason: body.reason === 'agent_noise' ? 'agent_noise' : 'hidden',
          learnPattern: Boolean(body.learnPattern),
        })
        if (!updated) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { workspaceId: updated.workspaceId, sessionId, hidden: true })
        return json(res, 200, { ok: true, session: updated }, req)
      }
      const deleteSessMatch = /^\/api\/v6\/sessions\/([^/]+)$/.exec(pathname)
      if (req.method === 'DELETE' && deleteSessMatch) {
        const sessionId = decodeURIComponent(deleteSessMatch[1])
        const blockReimport = url.searchParams.get('blockReimport') !== '0'
        const removed = store.deleteSession(sessionId, { blockReimport })
        if (!removed) return json(res, 404, { ok: false, error: '会话不存在' }, req)
        broadcast('conversation.listChanged', { sessionId, deleted: true })
        return json(res, 200, { ok: true, ...removed }, req)
      }

      // 13. Step 3: 项目多阶段接力流水线（pipelines）
      if (req.method === 'GET' && pathname === '/api/v6/pipelines') {
        const wsId = url.searchParams.get('workspaceId') || null
        return json(res, 200, { ok: true, pipelines: store.listPipelines(wsId) }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/pipelines') {
        const body = await readJsonBody(req)
        const result = await pipelineRunner.createPipeline(body)
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      const pipeAdvMatch = /^\/api\/v6\/pipelines\/([^/]+)\/advance$/.exec(pathname)
      if (req.method === 'POST' && pipeAdvMatch) {
        const pipeId = decodeURIComponent(pipeAdvMatch[1])
        const body = await readJsonBody(req)
        const result = await pipelineRunner.advancePipeline(pipeId, {
          overrideAgent: body.agent || body.overrideAgent || null,
          overrideGoal: body.goal || body.overrideGoal || null,
          accessMode: body.accessMode || null,
          permission: body.permission ?? null,
          runtimeMode: body.runtimeMode ?? null,
          parentPermission: body.parentPermission ?? null,
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      const pipeDecideMatch = /^\/api\/v6\/pipelines\/([^/]+)\/decide$/.exec(pathname)
      if (req.method === 'POST' && pipeDecideMatch) {
        const pipeId = decodeURIComponent(pipeDecideMatch[1])
        const body = await readJsonBody(req)
        const result = await pipelineRunner.decidePipeline(pipeId, {
          option: body.option,
          note: body.note || '',
          actor: body.actor || 'Owner',
          permission: body.permission ?? null,
        })
        if (result.ok && homeSteward && typeof homeSteward.clearYellowAlert === 'function') {
          homeSteward.clearYellowAlert(pipeId)
        }
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }

      // 14. Step 4: 移动端三层粘性派单与归位确认
      if (req.method === 'GET' && pathname === '/api/v6/mobile/pending-dispatches') {
        return json(res, 200, { ok: true, items: store.listPendingDispatches('pending') }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/mobile/dispatch') {
        const body = await readJsonBody(req)
        const result = await gateway.handleIncomingMessage({
          channel: 'mobile',
          eventId: body.eventId || `mob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          text: body.text,
          defaultWorkspaceId: body.defaultWorkspaceId || '02',
          defaultAgent: body.defaultAgent || 'DSH',
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/mobile/card-action') {
        const body = await readJsonBody(req)
        const result = await gateway.handleCardAction({
          channel: 'mobile',
          ...body,
        })
        return json(res, result.ok ? 200 : result.status || 400, result, req)
      }

      // 15. Step 1: 跨 Agent 互派闭环（orch_* 最小 API，同时作为 Step 2 前端契约）
      if (req.method === 'GET' && pathname === '/api/v6/orch/runs') {
        const wsId = url.searchParams.get('workspaceId') || null
        return json(res, 200, { ok: true, runs: orchEngine.listRuns(wsId) }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/dispatch') {
        const body = await readJsonBody(req)
        try {
          const writeScope = body.writeScope || body.write_scope || 'read-only'
          const rawPerm = body.permission
          const hasExplicitPerm = rawPerm !== undefined && rawPerm !== null && String(rawPerm).trim() !== ''
          const effectivePermission = hasExplicitPerm
            ? rawPerm
            : String(writeScope).trim().toLowerCase() !== 'read-only'
              ? 'auto-accept-edits'
              : null
          const result = await orchEngine.dispatchTask({
            runId: body.runId || null,
            workspaceId: body.workspaceId,
            fromSessionId: body.fromSessionId || body.from || body.sessionId,
            toAgent: body.toAgent || body.to || body.agent,
            toModel: body.toModel || body.model || null,
            title: body.title || null,
            spec: body.spec || body.task || body.prompt,
            dependsOn: Array.isArray(body.dependsOn) ? body.dependsOn : [],
            writeScope,
            permission: effectivePermission,
            parentTaskId: body.parentTaskId || null,
            parentPermission: body.parentPermission ?? null,
            runTitle: body.runTitle || null,
          })
          return json(res, 200, { ok: true, ...result }, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/done') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.completeDispatch({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            summary: body.summary || '',
            files: Array.isArray(body.files) ? body.files : String(body.files || '').split(','),
            status: body.status,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/ask') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.requestQuestion({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            question: body.question,
            detail: body.detail || '',
            sessionId: body.sessionId || null,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/gate') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.requestGate({
            taskId: body.taskId,
            dispatchId: body.dispatchId,
            sessionId: body.sessionId || null,
            workspaceId: body.workspaceId || null,
            agent: body.agent || null,
            question: body.question,
            detail: body.detail || '',
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      const orchGateMatch = /^\/api\/v6\/orch\/gate\/([^/]+)\/resolve$/.exec(pathname)
      if (req.method === 'POST' && orchGateMatch) {
        const approvalId = decodeURIComponent(orchGateMatch[1])
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.resolveGate({
            approvalId,
            decision: body.decision,
            reason: body.reason || '',
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/orch/cancel') {
        const body = await readJsonBody(req)
        try {
          const result = await orchEngine.cancelRunOrTask({
            runId: body.runId || null,
            taskId: body.taskId || null,
          })
          return json(res, 200, result, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'GET' && pathname === '/api/v6/orch/inbox') {
        const sessionId = url.searchParams.get('sessionId') || ''
        const unreadOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('unreadOnly') || '').toLowerCase())
        try {
          return json(res, 200, { ok: true, messages: orchEngine.getInbox(sessionId, { unreadOnly }) }, req)
        } catch (err) {
          return orchErrorResponse(res, err, req)
        }
      }
      if (req.method === 'GET' && pathname === '/api/v6/orch/notices') {
        const workspaceId = String(url.searchParams.get('workspaceId') || '').trim()
        const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get('limit') || 20))))
        const merged = []
        const seenKey = new Set()
        const addItem = (item) => {
          if (workspaceId && item.workspaceId !== workspaceId) return
          const key = item.approvalId
            ? `ap:${item.kind}:${item.approvalId}`
            : item.dispatchId
              ? `dsp:${item.kind}:${item.dispatchId}`
              : item.id
          if (seenKey.has(key)) return
          seenKey.add(key)
          merged.push(item)
        }
        for (const n of orchNotices) addItem(n)
        for (const ap of store.listPendingApprovals(workspaceId || null)) {
          addItem({
            id: `ntc-ap-${ap.id}`,
            kind: 'approval.created',
            level: 'action',
            workspaceId: ap.workspace_id || '',
            approvalId: ap.id,
            agent: ap.agent || null,
            title: ap.title || '待人工拍板',
            summary: ap.detail || ap.title || '',
            createdAt: ap.created_at || new Date().toISOString(),
          })
        }
        for (const ev of ontothinkBridge.listEvents({ workspaceId, unackedOnly: true, limit })) {
          addItem({
            id: `ntc-ev-${ev.id}`,
            kind: ev.type,
            level: 'info',
            workspaceId: ev.workspaceId || '',
            runId: ev.runId || null,
            taskId: ev.taskId || null,
            dispatchId: ev.dispatchId || null,
            agent: ev.agent || null,
            title: `${ev.agent || '子 Agent'} ${ev.type === 'orch.worker_done' ? '已完工回执' : '流转更新'}`,
            summary: ev.summary || '',
            createdAt: ev.createdAt || new Date().toISOString(),
          })
        }
        merged.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        const notices = merged.slice(0, limit)
        return json(res, 200, { ok: true, notices, count: notices.length }, req)
      }

      // 16. 知识图谱桥（OntoThink）知识衔接层与跨 Agent 上下文包接口
      if (req.method === 'GET' && pathname === '/api/v6/ontothink/events') {
        const workspaceId = url.searchParams.get('workspaceId') || ''
        const sinceSeq = Number(url.searchParams.get('sinceSeq') || 0)
        const unackedOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('unackedOnly') || '').toLowerCase())
        const limit = Number(url.searchParams.get('limit') || 50)
        const events = ontothinkBridge.listEvents({ workspaceId, sinceSeq, unackedOnly, limit })
        return json(res, 200, { ok: true, events }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/ontothink/events/ack') {
        const body = await readJsonBody(req)
        if (!Array.isArray(body.ids)) {
          return json(res, 400, { ok: false, error: 'ids 必须为数组' }, req)
        }
        return json(res, 200, ontothinkBridge.ackEvents(body.ids), req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/ontothink/context-pack') {
        const body = await readJsonBody(req)
        if (!body.workspaceId || !String(body.workspaceId).trim()) {
          return json(res, 400, { ok: false, error: '缺少 workspaceId' }, req)
        }
        const pack = ontothinkBridge.buildContextPack({
          workspaceId: String(body.workspaceId),
          query: body.query ? String(body.query) : '',
          maxChars: body.maxChars,
        })
        return json(res, 200, pack, req)
      }

      // 17. Raya 4.0 / 4.1: 控制塔飞行记录仪 + 确定性任务图 DAG API + 原生 Agent 直达跳转
      const resolveDispatchIssuer = (body = {}) => {
        const rawIssuer = String(body.issuer || '').trim()
        const rawSource = String(body.issuerSource || body.issuer_source || '').trim()
        const lowerIss = rawIssuer.toLowerCase()
        const lowerSrc = rawSource.toLowerCase()
        if (lowerIss === 'owner' || lowerIss === 'human' || lowerSrc === 'raya-app-manual' || lowerSrc === 'human') {
          return { issuer: 'Owner', issuerSource: rawSource || 'raya-app-manual' }
        }
        if (lowerIss === 'codex' || lowerIss === 'dot' || lowerIss.includes('codex') || lowerSrc === 'dot' || lowerSrc.includes('codex')) {
          return { issuer: 'Codex', issuerSource: rawSource || (lowerIss === 'dot' || lowerSrc === 'dot' ? 'dot' : 'codex') }
        }
        if (lowerIss === 'antigravity' || lowerIss === 'ag' || lowerIss.includes('antigravity') || lowerSrc.includes('antigravity')) {
          return { issuer: 'Antigravity', issuerSource: rawSource || 'antigravity' }
        }
        if (lowerIss === 'dsh' || lowerIss === 'gemini' || lowerIss === 'workbuddy') {
          const canon = lowerIss === 'dsh' ? 'DSH' : lowerIss === 'gemini' ? 'Gemini' : 'WorkBuddy'
          return { issuer: canon, issuerSource: rawSource || lowerIss }
        }
        return { issuer: '', issuerSource: rawSource || '' }
      }

      if (req.method === 'POST' && pathname === '/api/v6/control-tower/plans') {
        const body = await readJsonBody(req)
        try {
          const result = taskGraph.submitPlan(body)
          const { issuer, issuerSource } = resolveDispatchIssuer(body)
          const planConvId = String(body.conversationId || body.convId || body.parentConversationId || '').trim()
          const planParentRunId = String(body.parentRunId || '').trim()
          const planParentTaskId = String(body.parentTaskId || '').trim()
          if ((issuer || planConvId || planParentRunId || planParentTaskId) && Array.isArray(result.taskIds)) {
            for (const tid of result.taskIds) {
              controlTower.registerDispatchGroup({
                taskId: tid,
                workspaceId: result.workspaceId,
                parentRunId: planParentRunId,
                parentTaskId: planParentTaskId,
                conversationId: planConvId,
                issuer,
                issuerSource,
              })
            }
          }
          broadcast('controlTower.updated', { reason: 'plan_submitted', workspaceId: result.workspaceId, at: new Date().toISOString() })
          return json(res, 200, { ...result, ...(issuer ? { issuer, issuerSource } : {}) }, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'CYCLE_DETECTED' || msg.startsWith('MISSING_') || msg.startsWith('INVALID_') ? 400 : 500
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
      }
      let ordinaryDagNewAssignment=null
      const ctTaskRunMatch = /^\/api\/v6\/control-tower\/tasks\/([^/]+)\/runs$/.exec(pathname)
      if (req.method === 'POST' && ctTaskRunMatch) {
        const taskId = decodeURIComponent(ctTaskRunMatch[1])
        const body = await readJsonBody(req)
        if (receiptFlowJournal.tracks(body.runId || '',taskId)) {
          return json(res, 409, {ok:false,code:'FLOW_DISPATCH_AUTHORITY_REQUIRED'},req)
        }
        const requestedDagV2=body.receiptContract==='raya-local-v2'
        let dagRequestId=null
        if(requestedDagV2){
          try{dagRequestId=a03RequestId(body.requestId)}
          catch(err){return json(res,400,{ok:false,code:err.code,error:'任务请求号无效，未派发。'},req)}
        }
        const assignedDagReceipt=localReceipts?.assignedTask(taskId)
        if(assignedDagReceipt&&!dagRequestId)
          return json(res,409,{ok:false,code:'DAG_V2_ALREADY_DISPATCHED',error:'这项计划已绑定新版票；请从原票续发或退回后返工，未重复启动。'},req)
        const taskRow=requestedDagV2
          ?store.db.prepare('SELECT id,workspace_id,title,goal,assignee,acceptance_criteria,current_run_id,status FROM ct_tasks WHERE id=?').get(taskId)
          :null
        if(body.receiptContract==='raya-local-v2'&&!taskRow)
          return json(res,404,{ok:false,code:'TASK_NOT_FOUND',error:'找不到计划任务；未派发。'},req)
        if(taskRow&&(!taskRow.current_run_id||(assignedDagReceipt&&dagRequestId))){
          if(!localReceipts)return json(res,409,{ok:false,code:'DAG_V2_ENTRY_UNAVAILABLE',error:'新版任务入口尚未接通；未派发。'},req)
          if(!Object.keys(body).every(k=>['agent','receiptContract','requestId','autoReworkPrompt'].includes(k)))
            return json(res,400,{ok:false,code:'DAG_V2_INVALID_INTENT',error:'派发信息不正确；未派发。'},req)
          if(!taskRow.current_run_id&&taskRow.status!=='ready')return json(res,409,{ok:false,code:'DAG_V2_GRAPH_NOT_READY',
            error:'该计划任务的前置条件尚未满足，未派发，也未生成旧票。'},req)
          const planGroup=store.db.prepare('SELECT issuer,issuer_source FROM ct_receipt_groups WHERE task_id=? AND workspace_id=?').get(taskId,taskRow.workspace_id)
          ordinaryDagNewAssignment={taskId,body:{workspaceId:taskRow.workspace_id,agent:body.agent||taskRow.assignee,
            title:taskRow.title,prompt:taskRow.goal||taskRow.title,acceptanceCriteria:taskRow.acceptance_criteria,
            openNative:false,writeScope:'read-only',issuer:planGroup?.issuer||'Owner',issuerSource:planGroup?.issuer_source||'raya-app-manual',
            ...(Object.hasOwn(body,'autoReworkPrompt')?{autoReworkPrompt:body.autoReworkPrompt}:{}),
            ...(dagRequestId?{requestId:dagRequestId}:{})}}
        }else {
        try {
          const result = taskGraph.startOrDispatchRun({ taskId, ...body })
          const { issuer, issuerSource } = resolveDispatchIssuer(body)
          const runConvId = String(body.conversationId || body.convId || body.parentConversationId || '').trim()
          const runParentRunId = String(body.parentRunId || '').trim()
          const runParentTaskId = String(body.parentTaskId || '').trim()
          if (result.task?.workspaceId) {
            controlTower.registerDispatchGroup({
              taskId,
              runId: result.run?.id || '',
              workspaceId: result.task.workspaceId,
              parentRunId: runParentRunId,
              parentTaskId: runParentTaskId,
              conversationId: runConvId,
              issuer,
              issuerSource,
            })
          }
          broadcast('controlTower.updated', { reason: 'task_run_started', taskId, runId: result.run?.id, at: new Date().toISOString() })
          return json(res, 200, result, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'TASK_NOT_FOUND' ? 404 : 400
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
        }
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/events') {
        const body = await readJsonBody(req)
        if(freshTrial({runId:body?.runId})||freshTrial({taskId:body?.taskId}))return freshClosed()
        if (receiptFlowJournal.tracks(body.runId||'',body.taskId||'')) {
          return json(res, 409, {ok:false,code:'FLOW_EVENT_AUTHORITY_REQUIRED'},req)
        }
        try {
          const result = taskGraph.recordEvent(body)
          if (!result.ok) {
            return json(res, 400, result, req)
          }
          broadcast('controlTower.updated', { reason: 'task_event_recorded', eventId: result.eventId, taskId: result.task?.id || body.taskId || null, at: new Date().toISOString() })
          return json(res, 200, result, req)
        } catch (err) {
          const msg = String((err && err.message) || err)
          const status = msg === 'TASK_NOT_FOUND' ? 404 : 400
          return json(res, status, { ok: false, code: msg, error: msg }, req)
        }
      }
      const ctWsDagMatch = /^\/api\/v6\/control-tower\/workspaces\/([^/]+)\/dag$/.exec(pathname)
      if (req.method === 'GET' && ctWsDagMatch) {
        const wsId = decodeURIComponent(ctWsDagMatch[1])
        return json(res, 200, { ok: true, ...taskGraph.getWorkspaceDag(wsId) }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/overview') {
        return json(res, 200, { ok: true, ...controlTower.getOverview() }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/project-heatmap') {
        const days = Number(url.searchParams.get('days') || 15)
        const offsetDays = Number(url.searchParams.get('offset') || 0)
        const workspaces = registry.listWorkspaces()
        const runs = controlTower.listRuns({ includeArchived: true, limit: 500 }).runs || []
        const payload = buildProjectHeatmap({ workspaces, runs, days, offsetDays, now: new Date() })
        return json(res, 200, payload, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/island-state') {
        if (!isLoopbackRemote(req)) {
          return json(res, 403, { ok: false, code: 'LOCAL_ONLY', error: '顶部灵动岛状态仅限本机回环访问' }, req)
        }
        const runs = controlTower.listRuns({ includeArchived: false }).runs || []
        const pendingApprovals = store.listPendingApprovals()
        const workspaces = registry.listWorkspaces()
        const overview = controlTower.getOverview()
        const state = buildIslandState({
          runs,
          pendingApprovals,
          workspaces,
          overview,
          readSnapshot: (wsId, mId) => {
            try { return gateway.continuity.read(wsId, mId) } catch { return null }
          },
          now: new Date(),
          codexQuota: getCachedLocalCodexQuota(),
        })
        return json(res, 200, { ok: true, ...state }, req)
      }
      const dReadMatch=/^\/api\/v6\/control-tower\/runs\/(ctrun-flow-[a-f0-9]{36})\/delegated-read$/.exec(pathname)
      if (req.method==='POST' && dReadMatch) {
        if(!authed||!isLoopbackRemote(req)||originCheck===false||req.headers.origin!==url.origin)
          return json(res,403,{ok:false,code:'DELEGATE_READ_DENIED'},req)
        if(!delegatedRead||!delegatedRead.scopeAllowed(dReadMatch[1]))return json(res,403,{ok:false,code:'DELEGATE_READ_DENIED'},req)
        const chunks=[];let size=0,body
        for await(const part of req){size+=part.length;if(size>4096)return json(res,413,{ok:false,code:'DELEGATE_READ_LIMIT'},req);chunks.push(part)}
        try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{return json(res,400,{ok:false,code:'DELEGATE_READ_DENIED'},req)}
        try{
          const id=dReadMatch[1]
          const result=receiptFlowJournal.recordDelegateRead(id,body)
          return json(res,200,result,req)
        }catch(e){return json(res,409,{ok:false,code:e?.code==='DELEGATE_READ_NOT_AVAILABLE'?e.code:'DELEGATE_READ_DENIED'},req)}
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/runs') {
        const workspaceId = url.searchParams.get('workspaceId') || null
        const includeArchived = ['1', 'true', 'yes'].includes(
          String(url.searchParams.get('includeArchived') || '').toLowerCase(),
        )
        const listing=controlTower.listRuns({workspaceId,includeArchived})
        listing.runs=describeOrdinaryWatch(store.db,listing.runs,runtime)
        for(const r of listing.runs||[]){
          const id=r.runId||r.run_id||r.id
          if(!freshTrial({runId:id}))continue
          const rows=store.db.prepare('SELECT body FROM native_fresh_trial_receipts WHERE runId=? ORDER BY rowid').all(id).map(x=>JSON.parse(x.body))
          r.nativeFreshProof=rows
          const freshSession=freshTrial({runId:id})?.sessionId
          if(!rows.some(x=>x.phase==='native_delivered')&&!runtime.activeChildren?.has?.(freshSession)&&!r.archived)
            r.statusLabel='连接中断 · 原生状态未知'
        }
        return json(res,200,{ok:true,...listing},req)
      }
      const wallLessonsPath = path.join(store.dataDir || dataDir, 'wall-lessons.json')
      const wallLessonsMdPath = path.join(store.dataDir || dataDir, 'wall-lessons.md')
      const resolveDeliverableLedgerPath = () => {
        const candidates = [
          path.join(registry.docsRoot || path.join(os.homedir(), 'Documents'), '02-raya-control-tower', '03-deliverables', '20261215_Raya吃一堑长一智复盘账本_v1.md'),
          path.resolve(ROOT, '../../03-deliverables/20261215_Raya吃一堑长一智复盘账本_v1.md'),
        ]
        for (const p of candidates) {
          if (existsSync(p)) return p
        }
        return null
      }
      const readWallLessons = () => {
        try {
          if (!existsSync(wallLessonsPath)) return {}
          const raw = JSON.parse(readFileSync(wallLessonsPath, 'utf8'))
          const src = raw && typeof raw === 'object' && raw.lessons && typeof raw.lessons === 'object' ? raw.lessons : raw
          if (!src || typeof src !== 'object' || Array.isArray(src)) return {}
          const out = {}
          for (const [k, v] of Object.entries(src)) {
            const id = String(k || '').trim()
            if (!id || !v || typeof v !== 'object') continue
            out[id] = {
              pit: String(v.pit || '').slice(0, 600),
              lesson: String(v.lesson || '').slice(0, 600),
              updatedAt: String(v.updatedAt || ''),
            }
          }
          return out
        } catch {
          return {}
        }
      }
      const classifyLessonFingerprint = (pitRaw, lessonRaw) => {
        const pit = String(pitRaw || '').trim()
        const lesson = String(lessonRaw || '').trim()
        const normText = (s) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
        const hay = `${pit} ${lesson}`
        if (pit || lesson) {
          const keyNorm = normText(`${pit}|${lesson}`)
          if (keyNorm.length >= 6) {
            let label = ''
            if (/退出码\s*13|exit\s*13|挂载未命中|父目录.*文稿|documents.*挂载/i.test(hay)) label = '退出码 13 挂载未命中'
            else if (/退出码\s*18|exit\s*18|tcc|辅助功能权限/i.test(hay)) label = '退出码 18 辅助功能权限'
            else if (/退出码\s*14|exit\s*14|axvalue/i.test(hay)) label = '退出码 14 AXValue 写入失败'
            else if (/信号\s*15|sigterm|服务重启|进程重启/i.test(hay)) label = '信号 15 与服务重启中断'
            else if (/主窗口未就绪|最小化|ax\s*句柄/i.test(hay)) label = '主窗口未就绪 / AX 句柄丢失'
            else if (/防串话|盲扫|旧槽位/i.test(hay)) label = '防串话与盲扫卡顿'
            else label = (pit || lesson).slice(0, 42)
            return { key: `txt:${keyNorm.slice(0, 120)}`, label }
          }
        }
        if (/退出码\s*13|exit\s*13|挂载未命中|父目录.*文稿|documents.*挂载/i.test(hay)) {
          return { key: 'err:exit13-mount', label: '退出码 13 挂载未命中' }
        }
        if (/退出码\s*18|exit\s*18|tcc|辅助功能权限/i.test(hay)) {
          return { key: 'err:exit18-tcc', label: '退出码 18 辅助功能权限' }
        }
        if (/退出码\s*14|exit\s*14|axvalue/i.test(hay)) {
          return { key: 'err:exit14-axvalue', label: '退出码 14 AXValue 写入失败' }
        }
        if (/信号\s*15|sigterm|服务重启|进程重启/i.test(hay)) {
          return { key: 'err:sigterm-restart', label: '信号 15 与服务重启中断' }
        }
        if (/主窗口未就绪|最小化|ax\s*句柄/i.test(hay)) {
          return { key: 'err:window-not-ready', label: '主窗口未就绪 / AX 句柄丢失' }
        }
        if (/防串话|盲扫|旧槽位/i.test(hay)) {
          return { key: 'err:crosstalk-scan', label: '防串话与盲扫卡顿' }
        }
        const fallback = normText(pit || lesson).slice(0, 32) || 'other'
        return { key: `err:${fallback}`, label: (pit || lesson || '其他异常复盘').slice(0, 42) }
      }
      const buildWallLessonsMarkdown = (lessonsObj) => {
        const entries = Object.entries(lessonsObj || {}).filter(([id, v]) => id && v && typeof v === 'object')
        const deliverablePath = resolveDeliverableLedgerPath()
        let deliverableMd = ''
        if (deliverablePath) {
          try {
            deliverableMd = readFileSync(deliverablePath, 'utf8').trim()
          } catch { /* ignore */ }
        }
        if (entries.length === 0) {
          if (deliverableMd) return deliverableMd
          return [
            '# Raya 4.0 · 吃一堑，长一智 复盘账本',
            '',
            '> 本账本由 Raya 控制塔自动归集同类报错小票并提炼根因与避坑经验，持续追加更新。',
            '',
            '当前暂无已保存的复盘经验。点击小票墙中的复盘卡片即可记录「⚠️ 踩过的堑」与「💡 长了一智」。',
          ].join('\n')
        }
        let runsById = new Map()
        try {
          const list = controlTower.listRuns({ includeArchived: true }).runs || []
          runsById = new Map(list.map((r) => [String(r.id), r]))
        } catch { /* ignore */ }

        const groupMap = new Map()
        const coveredCodes = new Set()
        for (const [runId, item] of entries) {
          const run = runsById.get(String(runId)) || null
          const pit = String(item.pit || '').trim()
          const lesson = String(item.lesson || '').trim()
          const fp = classifyLessonFingerprint(pit, lesson)
          let g = groupMap.get(fp.key)
          if (!g) {
            g = {
              key: fp.key,
              label: fp.label,
              pit,
              lesson,
              updatedAt: String(item.updatedAt || ''),
              projects: new Set(),
              codes: [],
              runIds: [],
            }
            groupMap.set(fp.key, g)
          }
          g.runIds.push(runId)
          const code = run?.code ? `#${String(run.code).replace(/^#/, '')}` : `#${runId}`
          if (!g.codes.includes(code)) g.codes.push(code)
          coveredCodes.add(code.toUpperCase())
          if (run?.workspaceName || run?.workspaceId) {
            g.projects.add(String(run.workspaceName || run.workspaceId))
          }
          if (pit && !g.pit) g.pit = pit
          if (lesson && !g.lesson) g.lesson = lesson
          if (String(item.updatedAt || '') > g.updatedAt) g.updatedAt = String(item.updatedAt || '')
        }

        const groups = Array.from(groupMap.values()).sort(
          (a, b) => b.runIds.length - a.runIds.length || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
        )
        const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19)
        const lines = [
          '# Raya 4.0 · 吃一堑，长一智 复盘账本',
          '',
          `> 本账本由 Raya 控制塔自动归集同类报错小票并提炼根因与避坑经验，持续追加更新（最近同步：${nowStr} · 共归并 ${groups.length} 类根因 / ${entries.length} 张复盘小票）。`,
          '',
        ]
        groups.forEach((g, idx) => {
          lines.push('---', '')
          lines.push(`## ${idx + 1}. ${g.label} · 累计 \`×${g.runIds.length}\` 次`, '')
          if (g.projects.size > 0) {
            lines.push(`- **涉及项目**：${Array.from(g.projects).map((p) => `\`${p}\``).join('、')}`)
          }
          lines.push(`- **归并票号**：${g.codes.map((c) => `\`${c}\``).join('、')}`)
          lines.push('- **⚠️ 踩过的堑**：')
          lines.push(`  - ${g.pit || '（待补充根因说明）'}`)
          lines.push('- **💡 长了一智**：')
          lines.push(`  - ${g.lesson || '（待补充避坑经验）'}`)
          lines.push('')
        })

        if (deliverableMd) {
          const extraBlocks = deliverableMd
            .split(/\n(?=##\s+\d+\.)/)
            .slice(1)
            .filter((blk) => {
              const codesInBlk = Array.from(blk.matchAll(/#R-[A-Z0-9]+/gi)).map((m) => m[0].toUpperCase())
              if (codesInBlk.length === 0) return false
              return codesInBlk.some((c) => !coveredCodes.has(c))
            })
          if (extraBlocks.length > 0) {
            lines.push('---', '', '## 历史沉淀条目（来自 03-deliverables 账本）', '')
            for (const blk of extraBlocks) {
              lines.push(blk.trim(), '')
            }
          }
        }
        return lines.join('\n').trim() + '\n'
      }
      const syncWallLessonsMarkdown = (lessonsObj) => {
        const markdown = buildWallLessonsMarkdown(lessonsObj)
        try {
          mkdirSync(path.dirname(wallLessonsMdPath), { recursive: true })
          writeFileSync(wallLessonsMdPath, markdown, 'utf8')
        } catch { /* ignore */ }
        return markdown
      }
      const writeWallLessons = (lessonsObj) => {
        mkdirSync(path.dirname(wallLessonsPath), { recursive: true })
        writeFileSync(
          wallLessonsPath,
          JSON.stringify({ lessons: lessonsObj, updatedAt: new Date().toISOString() }, null, 2),
          'utf8',
        )
        syncWallLessonsMarkdown(lessonsObj)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/lessons') {
        return json(res, 200, { ok: true, lessons: readWallLessons() }, req)
      }
      if (req.method === 'GET' && pathname === '/api/v6/control-tower/lessons-md') {
        const lessons = readWallLessons()
        const markdown = syncWallLessonsMarkdown(lessons)
        return json(res, 200, { ok: true, markdown, filePath: wallLessonsMdPath }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/lessons') {
        const body = await readJsonBody(req)
        const lessons = readWallLessons()
        if (body && body.lessons && typeof body.lessons === 'object' && !Array.isArray(body.lessons)) {
          for (const [k, v] of Object.entries(body.lessons)) {
            const id = String(k || '').trim()
            if (!id || !v || typeof v !== 'object') continue
            const prev = lessons[id] || {}
            lessons[id] = {
              pit: String(v.pit !== undefined ? v.pit : prev.pit || '').trim().slice(0, 600),
              lesson: String(v.lesson !== undefined ? v.lesson : prev.lesson || '').trim().slice(0, 600),
              updatedAt: String(v.updatedAt || new Date().toISOString()),
            }
          }
          writeWallLessons(lessons)
          return json(res, 200, { ok: true, lessons }, req)
        }
        const runId = String(body?.runId || '').trim()
        if (!runId) {
          return json(res, 400, { ok: false, code: 'MISSING_RUN_ID', error: '缺少 runId' }, req)
        }
        const prev = lessons[runId] || {}
        lessons[runId] = {
          pit: String(body.pit !== undefined ? body.pit : prev.pit || '').trim().slice(0, 600),
          lesson: String(body.lesson !== undefined ? body.lesson : prev.lesson || '').trim().slice(0, 600),
          updatedAt: String(body.updatedAt || new Date().toISOString()),
        }
        writeWallLessons(lessons)
        return json(res, 200, { ok: true, lessons }, req)
      }
      if (req.method === 'POST' && pathname === '/api/v6/control-tower/nodes/resolve') {
        const body = await readJsonBody(req)
        const runId = String(body?.runId || '').trim()
        const nodeId = String(body?.nodeId || '').trim()
        const resolution = String(body?.resolution || '').trim()
        const reason = String(body?.reason || '').trim()
        if (!nodeId) {
          return json(res, 400, { ok: false, code: 'MISSING_NODE_ID', error: '缺少 nodeId' }, req)
        }
        const result = controlTower.resolveNode({ runId, nodeId, resolution, reason })
        if (!result.ok) {
          return json(res, 400, result, req)
        }
        broadcast('controlTower.updated', {
          reason: 'node_resolved',
          runId,
          nodeId,
          resolution,
          at: new Date().toISOString(),
        })
        return json(res, 200, result, req)
      }

      if (req.method === 'POST' && pathname === '/api/v6/control-tower/sweep-stale-errors') {
        const body = await readJsonBody(req)
        const wsFilter =
          body?.workspaceId != null && String(body.workspaceId).trim() !== ''
            ? String(body.workspaceId).trim()
            : null
        const parsedMinAge =
          body?.minAgeMinutes !== undefined && body?.minAgeMinutes !== null && body?.minAgeMinutes !== ''
            ? Number(body.minAgeMinutes)
            : 10
        const minAgeMinutes = Number.isFinite(parsedMinAge) && parsedMinAge >= 0 ? parsedMinAge : 10
        const minAgeMs = minAgeMinutes * 60 * 1000
        const nowMs = Date.now()
        const nowIso = new Date(nowMs).toISOString()

        const deriveAutoLesson = (pitText) => {
          const fp = classifyLessonFingerprint(pitText, '')
          const label = fp.label || ''
          if (fp.key === 'err:exit13-mount' || label.includes('退出码 13')) {
            return '派发前确认目标工作区已在 Gemini 槽位正确挂载并保留空闲可复用会话，避免退出码 13 挂载未命中。'
          }
          if (fp.key === 'err:exit18-tcc' || label.includes('退出码 18')) {
            return '检查 macOS 辅助功能（TCC）授权状态并保持前台控制权限有效，避免退出码 18 拦截。'
          }
          if (fp.key === 'err:exit14-axvalue' || label.includes('退出码 14')) {
            return '派发前确保目标输入框处于可编辑焦点状态，避免 AXValue 写入失败（退出码 14）。'
          }
          if (fp.key === 'err:sigterm-restart' || label.includes('信号 15')) {
            return '避免在长任务执行期间重启 Raya 或宿主进程；中断后优先通过控制塔复核并续发。'
          }
          if (fp.key === 'err:window-not-ready' || label.includes('主窗口未就绪')) {
            return '避免最小化或遮挡目标桌面应用主窗口，确保 AX 句柄就绪后再执行自动化派发。'
          }
          if (fp.key === 'err:crosstalk-scan' || label.includes('防串话')) {
            return '严格绑定目标槽位与工作区路径，禁止盲扫旧槽位以防跨会话串话与卡顿。'
          }
          return `自动归档归因（${label || '异常复盘'}）：已沉淀报错现场，后续同类任务派发前先核查运行环境、权限与工作区上下文状态。`
        }

        const activeRuns = controlTower.listRuns({ workspaceId: wsFilter, includeArchived: false }).runs || []
        const lessons = readWallLessons()
        const sweptIds = []

        for (const r of activeRuns) {
          if (!r || r.archived) continue
          if (r.tone !== 'err') continue
          const runNodes = Array.isArray(r.nodes) ? r.nodes : []
          if (runNodes.some((n) => n && n.status === 'running')) continue
          const refTs = Date.parse(r.updatedAt || r.createdAt || '')
          const ageMs = Number.isNaN(refTs) ? minAgeMs : nowMs - refTs
          if (ageMs < minAgeMs) continue

          const failedNode = [...runNodes].reverse().find((n) => n && n.status === 'failed') || null
          const extractedPit = String(
            failedNode?.errorReason || failedNode?.summary || r.summary || r.title || '任务执行异常失败',
          )
            .trim()
            .slice(0, 600)
          const autoLesson = deriveAutoLesson(extractedPit).slice(0, 600)

          const prev = lessons[r.id] || {}
          lessons[r.id] = {
            pit: String(prev.pit || extractedPit).trim().slice(0, 600),
            lesson: String(prev.lesson || autoLesson).trim().slice(0, 600),
            updatedAt: nowIso,
          }

          const tearRes = controlTower.tearRun(r.id)
          if (tearRes.ok) {
            sweptIds.push(r.id)
          }
        }

        if (sweptIds.length > 0) {
          writeWallLessons(lessons)
          broadcast('controlTower.updated', {
            reason: 'stale_errors_swept',
            workspaceId: wsFilter,
            sweptCount: sweptIds.length,
            sweptIds,
            at: nowIso,
          })
        }

        return json(res, 200, { ok: true, sweptCount: sweptIds.length, sweptIds }, req)
      }
      // A continuation has an explicit role. Review continuation reuses the original
      // delivery/criteria and NEVER enters the developer task/session creation path.
      const receiptFollowupMatch=/^\/api\/v6\/control-tower\/runs\/([^/]+)\/followup$/.exec(pathname)
      let receiptFollowupBody=null
      if(req.method==='POST'&&receiptFollowupMatch){
        receiptFollowupBody=await readJsonBody(req)
        const b=receiptFollowupBody
        if(b.role!==undefined&&!['review','execution'].includes(b.role))
          return json(res,400,{ok:false,code:'FOLLOWUP_ROLE_INVALID',error:'请选择执行续发或验收续发；未派发。'},req)
        if(b.role==='review'&&(typeof b.reviewAssignmentId!=='string'||!b.reviewAssignmentId||
           typeof b.replaceUnknown!=='boolean'||Object.keys(b).some(k=>!['role','reviewAssignmentId','replaceUnknown'].includes(k))))
          return json(res,400,{ok:false,code:'REVIEW_FOLLOWUP_INVALID',error:'验收续发只使用原交付与原验收标准；未派发。'},req)
      }
      const reviewRetryMatch=/^\/api\/v6\/control-tower\/runs\/([^/]+)\/(retry-review|new-review-assignment)\/([^/]+)$/.exec(pathname)||
        (receiptFollowupBody?.role==='review'?[null,receiptFollowupMatch[1],
          receiptFollowupBody.replaceUnknown?'new-review-assignment':'retry-review',receiptFollowupBody.reviewAssignmentId]:null)
      if(req.method==='POST'&&reviewRetryMatch){
        const runId=decodeURIComponent(reviewRetryMatch[1]), assignmentId=decodeURIComponent(reviewRetryMatch[3])
        const replaceUnknown=reviewRetryMatch[2]==='new-review-assignment'
        const sameDesktopOrigin=url.origin===`http://127.0.0.1:${server.address()?.port}`||
          url.origin===`http://localhost:${server.address()?.port}`
        if(!isLoopbackRemote(req)||!sameDesktopOrigin||originCheck===false||req.headers.origin!==url.origin||
           Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')))
          return json(res,403,{ok:false,code:'LOCAL_REVIEW_RETRY_SCOPE',error:'请从本机原票重试验收。'},req)
        const target=localReceipts?.retryTarget(runId,assignmentId,{replaceUnknown})
        const a=target?.attempt, fact=target?.delivery
        if(!a||!fact||localReceiptReviewer!=='DSH'||typeof launchLocalReceiptReview!=='function'||
           controlTower.archivedIds.has(a.root)||!localReceipts.root(a.root)||
           receiptFlowJournal.tracks(a.run,a.task)||receiptFlowJournal.tracks(a.root))
          return json(res,409,{ok:false,code:'LOCAL_REVIEW_RETRY_NOT_CONFIRMED',error:'没有可确认安全重试的本轮验收记录；未重试。'},req)
        const verifiedProviderPid=fact.verifiedProviderPid??
          (replaceUnknown?exactProviderPidForRecordedDelivery(effectiveGeminiTasksDir,{...fact,runId:a.run}):null)
        const witness=localReceiptGeminiEvidence(a,{stateDir:effectiveGeminiTasksDir,
          activePid:verifiedProviderPid,mode:'delivery',maxObservationAgeMs:Infinity})
        if(!witness?.artifact||['nativeSid','nativeReceiptId','deliveryId','outputVersion','artifactSha256'].some(k=>witness[k]!==fact[k]))
          return json(res,409,{ok:false,code:'LOCAL_REVIEW_RETRY_DELIVERY_CHANGED',error:'未能核实原交付仍为同一版本；未重试。'},req)
        const next=startReceiptReview(a,fact,{...witness,verifiedProviderPid},assignmentId,replaceUnknown)
        if(!next)return json(res,409,{ok:false,code:'LOCAL_REVIEW_RETRY_NOT_CONFIRMED',error:'本轮验收状态已经变化；未重试。'},req)
        broadcast('controlTower.updated',{reason:'local_receipt_review_retry_assigned',workspaceId:a.workspace,runId:a.root})
        return json(res,202,{ok:true,runId:a.run,rootRunId:a.root,assignmentId:next,state:'assigned_waiting_for_review_start'},req)
      }
      const ctTearMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/tear$/.exec(pathname)
      if (req.method === 'POST' && ctTearMatch) {
        const runId = decodeURIComponent(ctTearMatch[1])
        const ordinaryLocal=localReceipts?.root(runId)
        const originHost=url.hostname==='127.0.0.1'||url.hostname==='localhost'||url.hostname==='[::1]'
        // Local same-origin desktop clients already have authority to tear ordinary receipts.
        // Record only that desk action, not cryptographic ownership or business acceptance.
        const localDesktopArchive=Boolean(originHost && isLoopbackRemote(req) && originCheck!==false &&
          req.headers.origin===url.origin && !Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')))
        const result = ordinaryLocal ? controlTower.readAndArchiveLocalReceipt(runId,{localDesktopArchive}) : controlTower.tearRun(runId)
        if (result.ok) {
          broadcast('controlTower.updated', { reason: 'run_torn', runId, at: new Date().toISOString() })
        }
        const status = result.ok ? 200 : result.code === 'archive_persist_failed' ? 500 :
          result.code === 'LOCAL_RECEIPT_DESKTOP_REQUIRED' ? 403 : 400
        return json(res, status, result, req)
      }
      const ctCloseoutMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/technical-closeout$/.exec(pathname)
      if (req.method === 'POST' && ctCloseoutMatch) {
        const runId = decodeURIComponent(ctCloseoutMatch[1])
        if (receiptFlowJournal.tracks(runId)) {
          return json(res, 409, { ok: false, code: 'FLOW_CLOSEOUT_AUTHORITY_REQUIRED', error: '受保护流程票须经专用授权收口。' }, req)
        }
        if (!localReceipts) {
          return json(res, 409, { ok: false, code: 'LOCAL_CLOSEOUT_UNAVAILABLE', error: '本地收口入口不可用。' }, req)
        }
        const hasProxyHeader = Object.keys(req.headers).some((k) => k === 'forwarded' || k.startsWith('x-forwarded-'))
        if (!isLoopbackRemote(req) || hasProxyHeader) {
          return json(res, 403, { ok: false, code: 'LOCAL_CLOSEOUT_FORBIDDEN', error: '技术收口仅限本机回环访问。' }, req)
        }
        let body = {}
        try {
          body = await readJsonBody(req)
        } catch {
          return json(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是有效 JSON。' }, req)
        }
        const source = String(body?.source || 'qa_branch').trim()
        const sameOrigin = originCheck !== false && req.headers.origin === url.origin
        if (source === 'local_desktop_owner') {
          if (!sameOrigin) {
            return json(res, 403, { ok: false, code: 'LOCAL_CLOSEOUT_FORBIDDEN', error: '本机桌面确认验收需同源 Origin。' }, req)
          }
        } else if (source === 'qa_branch') {
          if (!authed && !sameOrigin) {
            return json(res, 403, { ok: false, code: 'LOCAL_CLOSEOUT_FORBIDDEN', error: 'QA 分支收口需鉴权或同源 Origin。' }, req)
          }
        } else {
          return json(res, 403, { ok: false, code: 'LOCAL_CLOSEOUT_FORBIDDEN', error: '不支持的收口来源。' }, req)
        }
        const allRuns = controlTower.listRuns({ includeArchived: true }).runs || []
        const targetRun = allRuns.find((r) => String(r.id) === runId) || null
        const resolvedRunIds = (Array.isArray(targetRun?.nodes) ? targetRun.nodes : [])
          .filter((n) => n && n.runId && n.status === 'failed' && n.eventType === 'failed' && (n.resolvedStatus === 'ignored' || n.resolvedStatus === 'healed'))
          .map((n) => n.runId)
        const result = localReceipts.recordMultiBranchCloseout({
          rootRunId: runId,
          qaRunId: body?.qaRunId || null,
          source,
          commander: body?.commander || '',
          summary: body?.summary || '',
          resolvedRunIds,
        })
        if (result.ok) {
          broadcast('controlTower.updated', { reason: 'local_receipt_closeout', runId, passedCount: result.passedCount, at: new Date().toISOString() })
          return json(res, 200, {
            ok: true,
            runId,
            passedCount: result.passedCount,
            qaRunId: result.qaRunId,
            commander: result.commander,
            headerPhase: 'technical_complete',
          }, req)
        }
        const status = result.code === 'LOCAL_RECEIPT_NOT_FOUND' ? 404 : 409
        return json(res, status, result, req)
      }
      const ctRestoreMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/restore$/.exec(pathname)
      if (req.method === 'POST' && ctRestoreMatch) {
        const runId = decodeURIComponent(ctRestoreMatch[1])
        const result = controlTower.restoreRun(runId)
        if (result.ok) {
          broadcast('controlTower.updated', { reason: 'run_restored', runId, at: new Date().toISOString() })
        }
        const status = result.ok ? 200 : result.code === 'archive_persist_failed' ? 500 : 400
        return json(res, status, result, req)
      }
      const ctFollowupMatch = /^\/api\/v6\/control-tower\/runs\/([^/]+)\/followup$/.exec(pathname)
      if (req.method === 'POST' && ctFollowupMatch) {
        const runId = decodeURIComponent(ctFollowupMatch[1])
        if(detachedOrdinary(runId,true))return unknownResponse()
        const body = receiptFollowupBody || await readJsonBody(req)
        // Do not upgrade an existing legacy receipt or silently fall back.
        if (Object.hasOwn(body,'technicalReviewRequired')&&typeof body.technicalReviewRequired!=='boolean') {
          return json(res,400,{ok:false,code:'ORDINARY_TECH_REVIEW_BAD_OPTION',error:'技术验收选择不正确；未派发。'},req)
        }
        if (body.technicalReviewRequired===true) {
          return json(res,409,{ok:false,code:'ORDINARY_TECH_REVIEW_NEW_DISPATCH_ONLY',
            error:'不能把已有普通票补成正式技术验收；受控返工须绑定已落账退回。未派发。'},req)
        }
        if (receiptFlowJournal.tracks(runId)) {
          return json(res, 409, {ok:false,code:'FLOW_DISPATCH_AUTHORITY_REQUIRED'},req)
        }
        const localFollowup=localReceipts?.root(runId)
        const localView=localFollowup?localReceipts.project({id:runId,nodes:[]}).receiptFlow:null
        if(localView&&body.role!=='execution'&&
           localView.nodes.some(n=>n.phase==='review_assigned'&&n.currentForAssignment)&&
           ['delivered_pending_review','testing'].includes(localView.headerPhase))
          return json(res,409,{ok:false,code:'REVIEW_FOLLOWUP_ROLE_REQUIRED',
            error:'本票当前在验收环节，请使用验收续发；不会创建开发分支。'},req)
        if(localFollowup&&localReceipts.project({id:runId,nodes:[]}).receiptFlow?.headerPhase==='returned')
          return json(res,409,{ok:false,code:'RECEIPT_V2_RETURN_REQUIRED',error:'退回后请绑定当前退回发起返工；未派发。'},req)
        const cleanPrompt = String(body.prompt || '').trim()
        if (!cleanPrompt) {
          return json(res, 400, { ok: false, error: 'MISSING_PROMPT' }, req)
        }

        const allRuns = controlTower.listRuns({ includeArchived: true }).runs || []
        const existingRun = allRuns.find((r) => String(r.id) === runId)
        if (!existingRun) {
          return json(res, 404, { ok: false, error: 'RUN_NOT_FOUND' }, req)
        }
        if (existingRun.archived) {
          const restoreRes = controlTower.restoreRun(runId)
          if (!restoreRes.ok) {
            const status = restoreRes.code === 'archive_persist_failed' ? 500 : 400
            return json(res, status, restoreRes, req)
          }
        }

        const normalizeFollowupAgent = (raw) => {
          const s = String(raw || 'DSH').trim().toLowerCase()
          if (!s || s === 'owner' || s === 'human' || s === '未记录' || s === 'unknown') return 'DSH'
          if (s.includes('antigravity') || s === 'ag' || s === 'chief') return 'Antigravity'
          if (s.includes('gemini')) return 'Gemini'
          if (s.includes('codex') || s.includes('openai')) return 'Codex'
          if (s.includes('workbuddy') || s === 'wb') return 'WorkBuddy'
          return 'DSH'
        }

        const nodes = Array.isArray(existingRun.nodes) ? existingRun.nodes : []
        const isValidExecAgent = (val) => {
          const s = String(val || '').trim().toLowerCase()
          return Boolean(s && s !== 'owner' && s !== 'human' && s !== '未记录' && s !== 'unknown')
        }
        const lastExecNode =
          [...nodes].reverse().find((n) => n && n.stepType !== 'origin' && n.stepType !== 'merge' && isValidExecAgent(n.agent)) ||
          [...nodes].reverse().find((n) => n && n.stepType !== 'origin' && isValidExecAgent(n.agent)) ||
          null

        const rawAgentInput =
          body.agent && isValidExecAgent(body.agent)
            ? body.agent
            : lastExecNode?.agent || (isValidExecAgent(existingRun.chiefAgent) ? existingRun.chiefAgent : 'DSH')
        const targetAgent = normalizeFollowupAgent(rawAgentInput)

        const workspaceId = String(existingRun.workspaceId || '').trim() || '02'
        const wsMatchObj = registry.listWorkspaces().find((w) => String(w.id) === workspaceId) || null
        const workspacePath =
          (wsMatchObj && wsMatchObj.path) ||
          nodes.find((n) => n && n.workspacePath)?.workspacePath ||
          ''

        const isInternalSessionRef = (val) => {
          const s = String(val || '').trim()
          return Boolean(s && (s.startsWith('sess-') || s.startsWith('imp-')))
        }

        const matchingAgentNodes = nodes.filter(
          (n) => n && n.agent && normalizeFollowupAgent(n.agent) === targetAgent,
        )

        let externalSid = ''
        for (let i = matchingAgentNodes.length - 1; i >= 0; i--) {
          const cand = String(matchingAgentNodes[i]?.externalSid || '').trim()
          if (!cand) continue
          if (isInternalSessionRef(cand)) {
            const refSess = store.getSession(cand)
            if (refSess?.externalSid) {
              externalSid = String(refSess.externalSid).trim()
              break
            }
          } else {
            externalSid = cand
            break
          }
        }
        if (!externalSid && existingRun.externalSid) {
          externalSid = String(existingRun.externalSid).trim()
        }
        if (
          !externalSid &&
          targetAgent === 'Gemini' &&
          String(existingRun.conversationId || '').includes('sidebar.conversation.')
        ) {
          externalSid = String(existingRun.conversationId).trim()
        }

        let existingSession = null
        const tryAdoptSession = (sid) => {
          if (existingSession || !sid) return
          const sess = store.getSession(String(sid).trim())
          if (
            sess &&
            String(sess.workspaceId) === workspaceId &&
            normalizeFollowupAgent(sess.agent) === targetAgent
          ) {
            existingSession = sess
          }
        }

        if (store.db) {
          try {
            const ctRunRow = store.db.prepare('SELECT session_ref FROM ct_runs WHERE id = ? LIMIT 1').get(runId)
            if (ctRunRow?.session_ref) tryAdoptSession(ctRunRow.session_ref)
          } catch { /* ignore */ }
          if (!existingSession && existingRun.taskId) {
            try {
              const ctTaskRun = store.db
                .prepare('SELECT session_ref FROM ct_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
                .get(existingRun.taskId)
              if (ctTaskRun?.session_ref) tryAdoptSession(ctTaskRun.session_ref)
            } catch { /* ignore */ }
          }
          if (!existingSession) {
            try {
              const orchDsp = store.db
                .prepare('SELECT to_session_id FROM orch_dispatches WHERE run_id = ? AND to_session_id IS NOT NULL ORDER BY created_at DESC')
                .all(runId)
              for (const d of orchDsp) tryAdoptSession(d.to_session_id)
            } catch { /* ignore */ }
          }
          if (!existingSession) {
            try {
              const orchRun = store.db.prepare('SELECT root_session_id FROM orch_runs WHERE id = ? LIMIT 1').get(runId)
              if (orchRun?.root_session_id) tryAdoptSession(orchRun.root_session_id)
            } catch { /* ignore */ }
          }
          if (!existingSession && externalSid) {
            try {
              const sessByExt = store.db
                .prepare('SELECT id FROM sessions WHERE workspace_id = ? AND agent = ? AND external_sid = ? ORDER BY updated_at DESC LIMIT 1')
                .get(workspaceId, targetAgent, externalSid)
              if (sessByExt?.id) tryAdoptSession(sessByExt.id)
            } catch { /* ignore */ }
          }
        }
        if (!existingSession) {
          for (let i = matchingAgentNodes.length - 1; i >= 0; i--) {
            const cand = String(matchingAgentNodes[i]?.externalSid || '').trim()
            if (cand && isInternalSessionRef(cand)) tryAdoptSession(cand)
          }
        }

        if (!externalSid && existingSession) {
          externalSid = String(existingSession.externalSid || existingSession.cliExternalSid || '').trim()
        }

        const existingSessionId = existingSession ? existingSession.id : null

        const rawScope =
          body.writeScope !== undefined && body.writeScope !== null && String(body.writeScope).trim() !== ''
            ? String(body.writeScope).trim().toLowerCase()
            : existingSession?.accessMode === 'read'
              ? 'read-only'
              : 'workspace-write'
        const isWrite = rawScope === 'write' || rawScope === 'workspace-write' || rawScope.startsWith('path:')
        const effectiveWriteScope = isWrite ? 'workspace-write' : 'read-only'
        const accessMode = isWrite ? 'write' : 'read'

        if (isWrite) {
          const holder = findManualWriteConflict(workspaceId, existingSessionId)
          if (holder) {
            return json(
              res,
              409,
              {
                ok: false,
                code: 'workspace_write_locked',
                holderSessionId: holder.id,
                error: `工作区 ${workspaceId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请改用只读或等待释放`,
              },
              req,
            )
          }
        }

        const effectiveModel = body.model
          ? String(body.model).trim()
          : targetAgent === 'DSH'
            ? 'workbuddy/deepseek-v4.1-flash'
            : targetAgent === 'WorkBuddy'
              ? 'hy4flash-free'
              : null

        const groupTarget = controlTower.findActiveGroupTarget({
          workspaceId,
          parentRunId: existingRun.parentRunId || runId,
          parentTaskId: existingRun.taskId || '',
          conversationId: existingRun.conversationId || '',
        })
        const effectiveParentRunId = groupTarget.parentRunId || existingRun.parentRunId || runId
        const effectiveParentTaskId = groupTarget.parentTaskId || existingRun.taskId || ''
        const effectiveConversationId = groupTarget.conversationId || existingRun.conversationId || ''
        const newReceiptParent=localReceipts?.root(effectiveParentRunId)

        if(newReceiptParent&&existingSessionId&&controlTowerTurnBindings.get(existingSessionId)&&
           !controlTowerTurnBindings.get(existingSessionId).settled)
          return json(res,409,{ok:false,code:'RECEIPT_V2_ORIGINAL_STILL_ACTIVE',error:'原生会话仍在执行，未重复续发。'},req)
        const recordFollowup=()=>{
        let sessionId = existingSessionId
        if (existingSession) {
          if (store.db && existingSession.accessMode !== accessMode) {
            try {
              store.db.prepare('UPDATE sessions SET access_mode = ? WHERE id = ?').run(accessMode, sessionId)
            } catch { /* ignore */ }
          }
          store.updateSessionState(sessionId, existingSession.state, {
            liveStep: `原地续发 · ${targetAgent} 启动中...`,
            ...(externalSid ? { externalSid } : {}),
          })
        } else {
          sessionId = `sess-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
          store.createSession({
            id: sessionId,
            workspaceId,
            agent: targetAgent,
            title: String(existingRun.title || cleanPrompt).slice(0, 80),
            accessMode,
            externalSid: externalSid || null,
            sourceCwd: workspacePath,
            state: createInitialSessionState(),
            liveStep: `原地续发 · ${targetAgent} 启动中...`,
          })
        }
        store.addMessage({ sessionId, role: 'user', who: 'Owner（小票续发）', content: cleanPrompt })

        const followupTaskId = `ct-fu-${workspaceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
        taskGraph.submitPlan({
          workspaceId,
          tasks: [
            {
              id: followupTaskId,
              title: `续发 · ${cleanPrompt.slice(0, 48)}`,
              goal: cleanPrompt.slice(0, 400),
              assignee: targetAgent,
            },
          ],
        })
        const dispatched = taskGraph.startOrDispatchRun({
          taskId: followupTaskId,
          agent: targetAgent,
          sessionRef: newReceiptParent ? sessionId : externalSid || sessionId,
        })
        const followupRunId = dispatched.run.id
        const effectiveIssuer = groupTarget.issuer || existingRun.issuer || ''
        const effectiveIssuerSource = groupTarget.issuerSource || existingRun.issuerSource || ''
        controlTower.registerDispatchGroup({
          taskId: followupTaskId,
          runId: followupRunId,
          workspaceId,
          parentRunId: effectiveParentRunId,
          parentTaskId: effectiveParentTaskId,
          conversationId: effectiveConversationId,
          issuer: effectiveIssuer,
          issuerSource: effectiveIssuerSource,
        })
        const start=taskGraph.recordEvent({
          runId: followupRunId,
          taskId: followupTaskId,
          type: 'started',
          summary: cleanPrompt.slice(0, 140),
          source: 'control-tower-followup',
        })
        if(newReceiptParent)localReceipts.register({root:newReceiptParent.root,run:followupRunId,task:followupTaskId,
          session:sessionId,workspace:workspaceId,worker:targetAgent,criteria:cleanPrompt,autoReview:false,
          startEvent:start.eventId,startSource:'control-tower-followup',reworkSid:targetAgent==='Gemini'?(externalSid||null):null})
        return {sessionId,followupRunId,followupTaskId,effectiveIssuer,effectiveIssuerSource}
        }
        const {sessionId,followupRunId,followupTaskId,effectiveIssuer,effectiveIssuerSource}=
         newReceiptParent?taskGraph._inTransaction(recordFollowup):recordFollowup()


        controlTowerTurnBindings.set(sessionId, {
          runId: followupRunId,
          taskId: followupTaskId,
          workspaceId,
          agent: targetAgent,
          settled: false,
        })
        startTurn(sessionId, cleanPrompt, { mode: 'control-tower-followup', model: effectiveModel })
        broadcast('conversation.listChanged', { workspaceId, sessionId })
        broadcast('controlTower.updated', {
          reason: 'run_followup',
          runId,
          workspaceId,
          agent: targetAgent,
          at: new Date().toISOString(),
        })

        let nativeJump = null
        if (body.openNative === true) {
          try {
            nativeJump = await jumpToNativeAgent(
              {
                agent: targetAgent,
                workspacePath,
                externalSid: externalSid || '',
                title: existingRun.title || '',
              },
              { execFn: jumpExecFn },
            )
          } catch (jumpErr) {
            nativeJump = { ok: false, error: String((jumpErr && jumpErr.message) || jumpErr) }
          }
        }

        return json(
          res,
          200,
          {
            ok: true,
            runId,
            workspaceId,
            workspacePath,
            agent: targetAgent,
            issuer: effectiveIssuer,
            issuerSource: effectiveIssuerSource,
            sessionId,
            externalSid: externalSid || null,
            writeScope: effectiveWriteScope,
            nativeJump,
          },
          req,
        )
      }
      const watchDispatchPath=pathname==='/api/v6/control-tower/ordinary-watch-dispatch'
      const freshDispatchPath=pathname==='/api/v6/control-tower/gemini/fresh-window-v1'
      if(req.method==='POST'&&(pathname==='/api/v6/control-tower/dispatch'||watchDispatchPath||freshDispatchPath||ordinaryDagNewAssignment)){
        const body = ordinaryDagNewAssignment?.body||await readJsonBody(req)
        if(!body||typeof body!=='object'||Array.isArray(body))return json(res,400,{ok:false,code:'INVALID_DISPATCH_BODY'},req)
        const asksOrdinary=watchDispatchPath
        if(!asksOrdinary&&Object.hasOwn(body,'ordinaryWatchIntent'))return json(res,409,{ok:false,code:'ORDINARY_WATCH_ONESHOT_DENIED'},req)
        if(asksOrdinary&&(!owGate||!authed||originCheck===false||!isLoopbackRemote(req)||
           !Object.keys(body).every(k=>['ordinaryWatchIntent','workspaceId','agent','writeScope','openNative','title','prompt'].includes(k))||
           body.workspaceId!=='02'||body.agent!=='Gemini'||body.writeScope!=='read-only'||body.openNative!==false))
          return json(res,409,{ok:false,code:'ORDINARY_WATCH_ONESHOT_DENIED',error:'本次巡检试点没有派发。请核对单次授权是否仍有效、项目、任务书或桥版本是否一致。'},req)
        const wantsFresh=freshDispatchPath
        if(!wantsFresh&&(Object.hasOwn(body,'freshSessionIntent')||req.headers['x-raya-fresh-signature']!==undefined))
          return json(res,409,{ok:false,code:'FRESH_DEDICATED_ROUTE_REQUIRED'},req)
        if(wantsFresh){
          if(!authed||!isLoopbackRemote(req)||url.origin!=='http://127.0.0.1:8790'||req.headers.origin!==url.origin||originCheck===false||Object.keys(req.headers).some(x=>x==='forwarded'||x.startsWith('x-forwarded-')))
            return json(res,403,{ok:false,code:'FRESH_LOCAL_AUTH_REQUIRED'},req)
          try{checkFreshRequest(body)}catch{return json(res,409,{ok:false,code:'FRESH_INVALID_REQUEST'},req)}
        }
        const ordinaryTech=body.technicalReviewRequired===true
        if (Object.hasOwn(body,'technicalReviewRequired')&&typeof body.technicalReviewRequired!=='boolean') {
          return json(res,400,{ok:false,code:'ORDINARY_TECH_REVIEW_BAD_OPTION',error:'技术验收选择不正确；未派发。'},req)
        }
        const rawFolder = String(body.newFolderName || '').trim()
        if (ordinaryTech) {
          if (!authed||!isLoopbackRemote(req)||originCheck===false||
              (req.headers.origin&&req.headers.origin!==url.origin)) {
            return json(res,403,{ok:false,code:'ORDINARY_TECH_REVIEW_LOCAL_AUTH_REQUIRED',
              error:'正式技术验收须走已授权的本机 Raya；未派发。'},req)
          }
          if (String(body.workspaceId || '').trim()!=='02'||String(body.agent||'').trim().toLowerCase()!=='gemini'||
              String(body.writeScope||'read-only').trim().toLowerCase()!=='read-only'||rawFolder||
              (body.openNative!==false&&body.openNative!==undefined)||body.receiptFlowIntent!=null||body.parentTaskId||
              body.conversationId||body.convId||body.parentConversationId) {
            return json(res,409,{ok:false,code:'ORDINARY_TECH_REVIEW_POLICY_SCOPE',
              error:'正式技术验收目前仅支持 02 Gemini 只读，不跳转应用；未派发。'},req)
          }
          const parent=String(body.parentRunId||'').trim()
          const cause=String(body.reworkOfEventId||'').trim()
          if (Boolean(parent)!==Boolean(cause)) return json(res,409,{ok:false,code:'ORDINARY_TECH_REVIEW_RETURN_REQUIRED',
            error:'同票返工须先有正式退回；未派发。'},req)
          if (!receiptFlowJournal.hasOrdinaryTechnicalAuthority()) {
            return json(res,409,{ok:false,code:'ORDINARY_TECH_REVIEW_NOT_CONFIGURED',
              error:'原生交付或具名 Max 技验入口尚未授权；已暂停，未走普通派单。'},req)
          }
        }
        const wantsVerifiedFlow = ordinaryTech || !!body.receiptFlowIntent ||
          receiptFlowJournal.tracks(body.parentRunId||'',body.parentTaskId||'')
        if (wantsVerifiedFlow && !ordinaryTech && !body.receiptFlowIntent) {
          return json(res,409,{ok:false,code:'FLOW_DISPATCH_AUTHORITY_REQUIRED'},req)
        }
        if (wantsVerifiedFlow && rawFolder) {
          return json(res,409,{ok:false,code:'FLOW_REGISTERED_WORKSPACE_REQUIRED'},req)
        }
        // Request IDs are only a receipt deduplication feature; permissions are
        // the existing route checks above and below, not possession of a key.
        let ordinaryRequestId=null
        if(!asksOrdinary&&!wantsFresh&&!wantsVerifiedFlow){
          if(Object.hasOwn(body,'reworkOfEventId')&&
             (typeof body.reworkOfEventId!=='string'||!body.reworkOfEventId.trim()||!body.parentRunId||rawFolder))
            return json(res,409,{ok:false,code:'RECEIPT_V2_RETURN_REQUIRED',error:'缺少原票或退回记录，未派发。'},req)
          try{ordinaryRequestId=a03RequestId(body.requestId)}
          catch(err){return json(res,400,{ok:false,code:err.code,error:'任务请求号无效，未派发。'},req)}
        }
        const preflightWsId = String(body.workspaceId || '').trim()
        const preflightEligible = enableDispatchPreflight &&
          pathname === '/api/v6/control-tower/dispatch' &&
          !asksOrdinary &&
          !wantsFresh &&
          !wantsVerifiedFlow &&
          !ordinaryTech &&
          !ordinaryDagNewAssignment &&
          !rawFolder &&
          !Object.hasOwn(body, 'reworkOfEventId') &&
          Boolean(preflightWsId && registry.listWorkspaces().some((w) => String(w.id) === preflightWsId)) &&
          Boolean(String(body.title || '').trim() || String(body.prompt || '').trim())
        const preflightResult = preflightEligible
          ? await runChannelPreflight({ runtime, agent: body.agent })
          : null
        let resolvedWsId = String(body.workspaceId || '').trim()
        let workspacePath = ''
        let prepareNewWorkspace=null

        if (rawFolder) {
          if (rawFolder.includes('..') || rawFolder.includes('/') || rawFolder.includes('\\') || rawFolder.includes('\0')) {
            return json(res, 400, { ok: false, code: 'INVALID_FOLDER_NAME', error: '新项目文件夹名不可包含路径分隔符或 ..' }, req)
          }
          const baseDocsRoot = registry.docsRoot || path.join(os.homedir(), 'Documents')
          const resolvedFolder = typeof registry.resolveWorkspaceFolder === 'function'
            ? registry.resolveWorkspaceFolder(rawFolder)
            : (() => {
                const targetPath = path.resolve(baseDocsRoot, rawFolder)
                const allWs = registry.listWorkspaces()
                const hit = allWs.find((w) => (w.path && path.resolve(w.path) === targetPath) || w.name === rawFolder)
                if (hit) return { ok: true, existing: true, id: String(hit.id), name: hit.name, path: hit.path || targetPath }
                const numMatch = /^(0[2-9]|[1-8]\d)-(.+)$/.exec(rawFolder)
                const candId = numMatch ? numMatch[1] : rawFolder
                if (rawFolder === '13-content-studio' || allWs.some((w) => String(w.id) === String(candId))) {
                  return { ok: false, status: 409, code: 'WORKSPACE_ID_CONFLICT', error: `工作区名称或 ID 冲突：${rawFolder}` }
                }
                return { ok: true, existing: false, id: candId, name: rawFolder, path: targetPath }
              })()
          if (!resolvedFolder.ok) {
            return json(res, resolvedFolder.status || 409, { ok: false, code: resolvedFolder.code || 'WORKSPACE_ID_CONFLICT', error: resolvedFolder.error || '工作区路径或 ID 冲突' }, req)
          }
          resolvedWsId = String(resolvedFolder.id)
          workspacePath = resolvedFolder.path
          if (!resolvedFolder.existing) {
            prepareNewWorkspace=()=>{
              mkdirSync(workspacePath,{recursive:true})
              for(const sub of ['01-inputs','02-work','03-deliverables','99-archive'])
                mkdirSync(path.join(workspacePath,sub),{recursive:true})
              if(typeof registry.registerWorkspace==='function') {
                const reg = registry.registerWorkspace({
                  id:resolvedWsId,name:rawFolder,path:workspacePath,desc:'Raya 控制塔新建项目工作区',
                })
                if (!reg) throw new Error('WORKSPACE_ID_CONFLICT')
              }
              registry.listWorkspaces()
            }
            if(!ordinaryRequestId){prepareNewWorkspace();prepareNewWorkspace=null}
          }
        } else {
          if (!resolvedWsId) {
            return json(res, 400, { ok: false, code: 'MISSING_WORKSPACE_ID', error: '请选择项目工作区或输入新项目文件夹名' }, req)
          }
          const ws = registry.listWorkspaces().find((w) => String(w.id) === resolvedWsId)
          if (!ws) {
            return json(res, 404, { ok: false, code: 'WORKSPACE_NOT_FOUND', error: `未找到工作区：${resolvedWsId}` }, req)
          }
          resolvedWsId = String(ws.id)
          workspacePath = ws.path || ''
        }

        const rawAgent = String(body.agent || 'DSH').trim().toLowerCase()
        const normAgent =
          rawAgent.includes('antigravity') || rawAgent === 'ag' || rawAgent === 'chief'
            ? 'Antigravity'
            : rawAgent.includes('gemini')
              ? 'Gemini'
              : rawAgent.includes('codex') || rawAgent.includes('openai')
                ? 'Codex'
                : rawAgent.includes('workbuddy') || rawAgent === 'wb'
                  ? 'WorkBuddy'
                  : 'DSH'

        const cleanPrompt = String(body.prompt || '').trim()
        const cleanTitle = String(body.title || '').trim() || cleanPrompt.slice(0, 64)
        if (!cleanTitle && !cleanPrompt) {
          return json(res, 400, { ok: false, code: 'MISSING_REQUIRED_FIELD', error: '请填写任务标题或任务指令' }, req)
        }
        const effectivePrompt = cleanPrompt || cleanTitle

        const rawScope = String(body.writeScope || 'read-only').trim().toLowerCase()
        const isWrite = rawScope === 'write' || rawScope === 'workspace-write' || rawScope.startsWith('path:')
        const accessMode = isWrite ? 'write' : 'read'
        const writeLockReply=()=>{
          const holder=isWrite?findManualWriteConflict(resolvedWsId):null
          return holder?{ok:false,code:'workspace_write_locked',holderSessionId:holder.id,
            error:`工作区 ${resolvedWsId} 已有写会话 ${holder.id}（${holder.agent}）运行中；请改用只读或等待释放`}:null
        }
        if(!ordinaryRequestId){
          const lock=writeLockReply()
          if(lock)return json(res,409,lock,req)
        }

        const effectiveModel = body.model
          ? String(body.model).trim()
          : normAgent === 'DSH'
            ? 'workbuddy/deepseek-v4.1-flash'
            : normAgent === 'WorkBuddy'
              ? 'hy4flash-free'
              : null

        const rawParentRunId = String(body.parentRunId || '').trim()
        const rawParentTaskId = String(body.parentTaskId || '').trim()
        const rawConversationId = String(body.conversationId || body.convId || body.parentConversationId || '').trim()
        const { issuer: parsedIssuer, issuerSource: parsedIssuerSource } = resolveDispatchIssuer(body)
        const groupTarget = wantsFresh?{matched:false,parentRunId:'',parentTaskId:'',conversationId:''}:controlTower.findActiveGroupTarget({
          workspaceId: resolvedWsId,
          parentRunId: rawParentRunId,
          parentTaskId: rawParentTaskId,
          conversationId: rawConversationId,
        })
        if(freshTrial({runId:rawParentRunId})||freshTrial({runId:groupTarget?.parentRunId})||
           freshTrial({taskId:rawParentTaskId})||freshTrial({nativeSid:rawConversationId}))return freshClosed()
        if(detachedOrdinary(rawParentRunId,true)||detachedOrdinary(groupTarget?.parentRunId,true))return unknownResponse()
        let effectiveIssuer = (groupTarget.matched && groupTarget.issuer) ? groupTarget.issuer : parsedIssuer
        let effectiveIssuerSource = (groupTarget.matched && groupTarget.issuerSource) ? groupTarget.issuerSource : parsedIssuerSource
        if (ordinaryTech && String(groupTarget.parentRunId||'')!==rawParentRunId) {
          return json(res,409,{ok:false,code:'ORDINARY_TECH_REVIEW_RETURN_REQUIRED',
            error:'原票未核实；未派发或新建小票。'},req)
        }

        let sessionId='',ctTaskId=ordinaryDagNewAssignment?.taskId||''
        const allocateDispatchIds=()=>{
          sessionId||=`sess-${resolvedWsId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
          ctTaskId||=`ct-${resolvedWsId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
        }
        if(!ordinaryRequestId)allocateDispatchIds()
        let once=null
        if(asksOrdinary){
          try{
            if(groupTarget.matched||wantsVerifiedFlow)throw Error()
            once=owGate.validate(req,body,realpathSync(workspacePath))
            if(!once||runtime.ordinaryWatchProof?.()?.sha256!==once.bridgeSha256)throw Error()
            effectiveIssuer=once.issuer
            effectiveIssuerSource='verified-local-ordinary-watch'
          }
          catch{return json(res,409,{ok:false,code:'ORDINARY_WATCH_ONESHOT_DENIED',error:'本次巡检试点没有派发。请核对单次授权是否仍有效、项目、任务书或桥版本是否一致。'},req)}
        }
        let permit=null, allocatedRunId='',fresh=null
        if(wantsFresh){
          allocatedRunId='ctrun-fresh-'+crypto.randomBytes(18).toString('hex')
          try{fresh=claimFresh({body,authorization:req.headers['x-raya-fresh-signature'],workspacePath,configDir:freshWindowConfigDir,runId:allocatedRunId,taskId:ctTaskId,sessionId})
          }catch{return json(res,409,{ok:false,code:'FRESH_SCOPE_NOT_READY'},req)}
          effectiveIssuer='Dot';effectiveIssuerSource='verified-readonly-fresh-window'
        }
        if (wantsVerifiedFlow || receiptFlowJournal.tracks(groupTarget.parentRunId||'',groupTarget.parentTaskId||'')) {
          if ((!ordinaryTech&&!body.receiptFlowIntent) || body.openNative===true || !rawFolder && !workspacePath ||
              normAgent!=='Gemini'||accessMode!=='read') return json(res,409,{ok:false,code:'FLOW_DISPATCH_AUTHORITY_REQUIRED'},req)
          try {
            allocateDispatchIds()
            allocatedRunId=`ctrun-flow-${crypto.randomBytes(18).toString('hex')}`
            permit=receiptFlowJournal.prepareDispatch(req, {
              workspaceId:resolvedWsId,workspacePath:realpathSync(workspacePath),agent:normAgent,accessMode,
              openNative:false,sessionId,taskId:ctTaskId,runId:allocatedRunId,
              parentRunId:groupTarget.parentRunId||'', parentTaskId:groupTarget.parentTaskId||'',
              intent:body.receiptFlowIntent,title:cleanTitle,prompt:effectivePrompt,
              ...(ordinaryTech?{entryMode:ORDINARY_TECHNICAL_UI,model:effectiveModel,
                reworkOfEventId:String(body.reworkOfEventId||'').trim()}:{})
            })
            if (ordinaryTech) {
              effectiveIssuer=receiptFlowJournal.ordinaryDispatchActor(permit)
              effectiveIssuerSource='verified-local-technical-dispatch'
            }
          } catch(err) {
            const code=err?.code||'FLOW_DISPATCH_AUTHORITY_REQUIRED'
            return json(res,409,{ok:false,code,...(ordinaryTech?{error:code==='ORDINARY_TECH_REVIEW_RETURN_REQUIRED'
              ? '尚无绑定当前版本的正式退回；未派发。'
              : '未核同原票权限、原生交付接线或具名 Max 技验；未派发。'}:{})},req)
          }
        }
        const localParent=groupTarget.parentRunId?localReceipts?.root(groupTarget.parentRunId):null
        const localCause=typeof body.reworkOfEventId==='string'?body.reworkOfEventId:''
        const createsLocal=Boolean(localReceipts&&!permit&&!once&&!fresh&&!groupTarget.matched&&!rawParentRunId&&!rawParentTaskId)
        const localRework=localParent&&!permit&&!once&&!fresh&&localReceipts.returnFor(localParent.root,localCause)
        const managedCause=localCause&&!permit&&!once&&!fresh
        // Retries after the original return has been consumed can only return
        // the stored execution. They cannot authorize a new dispatch.
        const consumed=managedCause&&localParent&&ordinaryRequestId&&!localRework&&store.db.prepare(
          'SELECT * FROM ct_local_receipt_v2 WHERE root=? AND parent_cause=? AND workspace=?').get(localParent.root,localCause,resolvedWsId)
        if(managedCause&&(!localParent||localParent.root!==rawParentRunId||localParent.workspace!==resolvedWsId||
           (!consumed&&(!localRework?.nativeSid||localRework.attempt.worker!==normAgent))||accessMode!=='read'||body.openNative===true))
          return json(res,409,{ok:false,code:'RECEIPT_V2_RETURN_REQUIRED',error:'新版票返工须绑定当前退回及原生会话，只读且不跳转；未派发。'},req)
        const useLocal=Boolean(createsLocal||(localParent&&!permit&&!once&&!fresh))
        const allowLocalReview=isLoopbackRemote(req)&&originCheck!==false&&!req.headers.forwarded&&
          !Object.keys(req.headers).some(k=>k.startsWith('x-forwarded-'))&&
          (authed||req.headers.origin===`http://127.0.0.1:${server.address()?.port}`||req.headers.origin===`http://localhost:${server.address()?.port}`)
        const autoPlan=Object.hasOwn(body,'autoReworkPrompt')
        if(autoPlan&&(!ordinaryDagNewAssignment||!useLocal||!authed||!allowLocalReview||!ordinaryRequestId||
           !launchLocalReceiptReview||localReceiptReviewer!=='DSH'||resolvedWsId!=='02'||normAgent!=='Gemini'||
           typeof body.autoReworkPrompt!=='string'||!body.autoReworkPrompt.trim()||Buffer.byteLength(body.autoReworkPrompt)>8192))
          return json(res,409,{ok:false,code:'PLAN_CORRECTION_NOT_ALLOWED'},req)
        const localCriteria=localRework?.attempt.criteria||consumed?.criteria||
          (typeof body.acceptanceCriteria==='string'&&body.acceptanceCriteria.trim().length>0?body.acceptanceCriteria.trim():effectivePrompt)
        if(useLocal&&Buffer.byteLength(localCriteria)>128*1024)return json(res,400,{ok:false,code:'RECEIPT_V2_CRITERIA_TOO_LARGE',error:'任务或验收标准超出长度，未派发。'},req)
        const continuationSid=once?.nativeSid||localRework?.nativeSid||(permit?receiptFlowJournal.ordinaryDispatchNativeSid(permit):null)
        const supervision=permit?receiptFlowJournal.ordinaryDispatchSupervision(permit):null
        const supervisionMode=supervision?.mode
        if(supervisionMode&&runtime.supportsGeminiSupervision?.(supervision.digest)!==true)
          return json(res,409,{ok:false,code:'GEMINI_SUPERVISION_PROVIDER_NOT_APPROVED',error:'GeminiDock 只查验能力未核实；未派发。'},req)
        if(ordinaryRequestId&&!useLocal)return json(res,409,{
          ok:false,code:'A03_MANAGED_ENTRY_REQUIRED',error:'此请求没有绑定普通新版派单，未创建小票。'},req)
        const stableDispatchScope=ordinaryRequestId?{
          // Do not hash transient grouping match/seat availability: a just
          // created receipt can itself change those lookups on retry.
          entry:ordinaryDagNewAssignment?'new_dag_assignment':'dispatch',dagTaskId:ordinaryDagNewAssignment?.taskId||'',
          workspacePath,folder:rawFolder,agent:normAgent,model:effectiveModel,writeScope:rawScope,
          ...(managedCause?{reworkOfEventId:localCause}:{}),
          ...(autoPlan?{autoReworkPrompt:body.autoReworkPrompt}:{}),
          title:cleanTitle,prompt:effectivePrompt,criteria:localCriteria,openNative:body.openNative===true,
          parentRunId:rawParentRunId,parentTaskId:rawParentTaskId,conversationId:rawConversationId,
          issuer:parsedIssuer,issuerSource:parsedIssuerSource,
        }:null
        const dispatchReply=(rid,sid,tid)=>({
          ok:true,workspaceId:resolvedWsId,workspacePath,agent:normAgent,issuer:effectiveIssuer,
          issuerSource:effectiveIssuerSource,model:effectiveModel,writeScope:isWrite?'workspace-write':'read-only',
          sessionId:sid,runId:rid,taskId:tid,
          ...(ordinaryTech?{technicalReview:{entryMode:ORDINARY_TECHNICAL_UI,status:'registered_waiting_native'}}:{}),
          parentRunId:groupTarget.parentRunId||null,parentTaskId:groupTarget.parentTaskId||null,
          conversationId:groupTarget.conversationId||null,grouped:Boolean(groupTarget.matched),
        })
        const recordRayaDispatch=()=>{
          allocateDispatchIds()
          if(prepareNewWorkspace)prepareNewWorkspace()
          store.createSession({id:sessionId,workspaceId:resolvedWsId,agent:normAgent,title:cleanTitle.slice(0,80),
            accessMode,sourceCwd:workspacePath,externalSid:continuationSid,state:createInitialSessionState(),liveStep:`已派发 · ${normAgent} 启动中...`})
          store.addMessage({sessionId,role:'user',who:(ordinaryTech||once||fresh||useLocal)&&effectiveIssuer?effectiveIssuer:'Owner',content:effectivePrompt})
          if(ordinaryDagNewAssignment){
            const task=store.db.prepare('SELECT current_run_id,status,workspace_id FROM ct_tasks WHERE id=?').get(ctTaskId)
            const prerequisites=store.db.prepare(`SELECT 1 FROM ct_dependencies d LEFT JOIN ct_tasks t ON t.id=d.depends_on_task_id
              WHERE d.task_id=? AND (t.id IS NULL OR t.status<>'accepted') LIMIT 1`).get(ctTaskId)
            if(!createsLocal||!task||task.current_run_id||task.status!=='ready'||task.workspace_id!==resolvedWsId||prerequisites)
              throw Object.assign(new Error('DAG_V2_NO_LONGER_READY'),{code:'DAG_V2_NO_LONGER_READY'})
          }else taskGraph.submitPlan({
            workspaceId: resolvedWsId,
            tasks: [
              {
                id: ctTaskId,
                title: cleanTitle.slice(0, 80),
                goal: effectivePrompt.slice(0, 400),
                assignee: normAgent,
              },
            ],
          })
          const dispatched = taskGraph.startOrDispatchRun({
            taskId: ctTaskId,
            agent: normAgent,
            sessionRef: sessionId,
            ...(allocatedRunId ? {runId:allocatedRunId} : {}),
          })
          const runId = dispatched.run.id
          if(fresh){
            ensureFreshTable()
            store.db.prepare('INSERT INTO native_fresh_trial_receipts(runId,phase,body) VALUES(?,?,?)').run(runId,'registered',JSON.stringify({phase:'registered',runId,taskId:ctTaskId,nonce:fresh.nonce}))
          }
          const group=controlTower.registerDispatchGroup({
            taskId: ctTaskId,
            runId,
            workspaceId: resolvedWsId,
            parentRunId: groupTarget.parentRunId,
            parentTaskId: groupTarget.parentTaskId,
            conversationId: groupTarget.conversationId,
            issuer: effectiveIssuer,
            issuerSource: effectiveIssuerSource,
          })
          const dispatchEvent = taskGraph.recordEvent({
            runId,
            taskId: ctTaskId,
            type: 'started',
            summary: effectivePrompt.slice(0, 140),
            source: 'control-tower',
          })
          if(useLocal){
            if(!group||!dispatchEvent?.eventId)throw Object.assign(new Error('RECEIPT_V2_NOT_COMMITTED'),{code:'RECEIPT_V2_NOT_COMMITTED'})
            localReceipts.register({root:localParent?.root||runId,run:runId,task:ctTaskId,session:sessionId,
              worker:normAgent,workspace:resolvedWsId,criteria:localCriteria,
              autoReview:allowLocalReview&&resolvedWsId==='02'&&normAgent==='Gemini'&&accessMode==='read'&&body.openNative!==true,
              parentCause:localRework?localCause:null,reworkSid:localRework?.nativeSid||null,startEvent:dispatchEvent.eventId})
            if(autoPlan)store.db.prepare('INSERT INTO ct_plan_rework_once(run,prompt,expires) VALUES(?,?,?)')
              .run(runId,body.autoReworkPrompt,Date.now()+3600000)
          }
          if(permit){
            if(!group||!dispatchEvent?.eventId)throw Object.assign(new Error('FLOW_DISPATCH_NOT_COMMITTED'),{code:'FLOW_DISPATCH_NOT_COMMITTED'})
            receiptFlowJournal.commitDispatch(permit,dispatchEvent.eventId)
          }
          if(once){
            if(!group||!dispatchEvent?.eventId)throw Error('ONESHOT_INCOMPLETE')
            const keys={runId,taskId:ctTaskId,sessionId};owGate.bind(once,keys)
            if(!markOrdinaryWatch(store.db,keys))throw Error('ONESHOT_INCOMPLETE')
          }
          return runId
        }
        let runId,storedReply=null
        if(permit||once||fresh||useLocal){
          // All receipt rows, the canonical intent and the original result
          // belong to one existing synchronous transaction. Replays never
          // allocate IDs, create a session, broadcast a new start, or jump.
          try{
            const result=taskGraph._inTransaction(()=>{
              const claim=readA03Intent(store.db,'managed_dispatch',resolvedWsId,ordinaryRequestId,stableDispatchScope)
              if(claim?.replayed){
                const r=claim.refs
                const a=localReceipts.attempt(r.runId)
                const s=store.getSession(r.sessionId)
                if(!a||(consumed&&a.run!==consumed.run)||a.task!==r.taskId||a.session!==r.sessionId||a.workspace!==resolvedWsId||
                   !s||s.workspaceId!==resolvedWsId)throw Object.assign(new Error(),{code:'A03_RECEIPT_REFERENCE_MISSING'})
                return {replayed:true,reply:a03IntentResult(claim,{...r,workspacePath,nativeJump:null})}
              }
              if(consumed)throw Object.assign(new Error(),{code:'RECEIPT_V2_RETURN_REQUIRED'})
              if(claim){
                if(ordinaryDagNewAssignment&&localReceipts.assignedTask(ordinaryDagNewAssignment.taskId)){
                  return {alreadyAssigned:true}
                }
                const lock=writeLockReply()
                if(lock)return {lock}
              }
              if(preflightResult&&!preflightResult.ok)return {preflightBlocked:preflightResult}
              const rid=recordRayaDispatch()
              if(!claim)return {runId:rid}
              const update=store.db.prepare(`UPDATE ct_a03_attempt_ids SET request_id=?,payload_hash=?
                WHERE workspace_id=? AND run_id=? AND logical_task_id=? AND request_id IS NULL`)
                .run(claim.requestId,claim.payloadHash,resolvedWsId,rid,ctTaskId)
              if(update.changes!==1)throw Object.assign(new Error(),{code:'A03_ATTEMPT_NOT_BOUND'})
              const reply=dispatchReply(rid,sessionId,ctTaskId)
              const {workspacePath:_omittedPath,...refs}=reply
              return {runId:rid,reply:commitA03Intent(store.db,claim,reply,refs)}
            })
            if(result.lock)return json(res,409,result.lock,req)
            if(result.alreadyAssigned)return json(res,409,{ok:false,code:'DAG_V2_ALREADY_DISPATCHED',
              error:'这项计划已绑定新版票；请从原票续发或退回后返工，未重复启动。'},req)
            if(result.replayed)return json(res,200,result.reply,req)
            if(result.preflightBlocked){
              const {status:preflightStatus,...preflightBody}=result.preflightBlocked
              return json(res,preflightStatus||409,preflightBody,req)
            }
            runId=result.runId;storedReply=result.reply||null
          }catch(err){
            const code=err?.code||'FLOW_DISPATCH_NOT_COMMITTED'
            const error=code==='A03_REQUEST_CONFLICT'?'同一请求号已绑定另一份派单内容；没有重复派发。':
              code==='A03_RECEIPT_REFERENCE_MISSING'?'原派单记录无法完整读取，没有重复派发。':
              '正式派发凭据未完整落盘；未调用原生席位。'
            return json(res,409,{ok:false,code,error},req)
          }
        }else{
          if(preflightResult&&!preflightResult.ok){
            const {status:preflightStatus,...preflightBody}=preflightResult
            return json(res,preflightStatus||409,preflightBody,req)
          }
          runId=recordRayaDispatch()
        }

        controlTowerTurnBindings.set(sessionId, {
          runId,
          taskId: ctTaskId,
          workspaceId: resolvedWsId,
          agent: normAgent,
          settled: false,
          ...(once?{ordinaryWatchOnce:once}:{}),
          ...(fresh?{fresh}:{}),
          ...(supervisionMode?{supervisionMode,supervisionDigest:supervision.digest}:{}),
        })
        startTurn(sessionId, effectivePrompt, { mode: 'control-tower-dispatch', model: effectiveModel })
        broadcast('conversation.listChanged', { workspaceId: resolvedWsId, sessionId })
        broadcast('controlTower.updated', {
          reason: 'dispatched',
          workspaceId: resolvedWsId,
          sessionId,
          runId,
          taskId: ctTaskId,
          parentRunId: groupTarget.parentRunId || null,
          parentTaskId: groupTarget.parentTaskId || null,
          conversationId: groupTarget.conversationId || null,
          grouped: Boolean(groupTarget.matched),
          agent: normAgent,
          issuer: effectiveIssuer,
          issuerSource: effectiveIssuerSource,
          at: new Date().toISOString(),
        })

        let nativeJump = null
        if (body.openNative === true) {
          try {
            nativeJump = await jumpToNativeAgent(
              { agent: normAgent, workspacePath, externalSid: '', title: cleanTitle },
              { execFn: jumpExecFn },
            )
          } catch (jumpErr) {
            nativeJump = { ok: false, error: String((jumpErr && jumpErr.message) || jumpErr) }
          }
        }

        return json(
          res,
          200,
          {...(storedReply||dispatchReply(runId,sessionId,ctTaskId)),nativeJump},
          req,
        )
      }
      if (req.method === 'POST' && pathname === '/api/v6/jump') {
        const body = await readJsonBody(req)
        let workspacePath = body.workspacePath ? String(body.workspacePath).trim() : ''
        if (!workspacePath && body.workspaceId) {
          const ws = registry.listWorkspaces().find((w) => String(w.id) === String(body.workspaceId))
          if (ws && ws.path) workspacePath = ws.path
        }
        const result = await jumpToNativeAgent(
          {
            agent: body.agent,
            workspacePath,
            externalSid: body.externalSid || '',
            title: body.title || '',
          },
          { execFn: jumpExecFn },
        )
        return json(res, result.ok ? 200 : 400, result, req)
      }

      // 18. Mac 本机回环限定：事项快照读写（不向远程开放，严格校验挂载工作区与简短安全 ID）
      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/v6/local/matter-snapshot') {
        const localHost = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1'
        const hasProxyHeader = Boolean(req.headers.forwarded) || Object.keys(req.headers).some((k) => k.startsWith('x-forwarded-'))
        if (!isLoopbackRemote(req) || !localHost || hasProxyHeader) {
          return json(res, 403, { ok: false, code: 'LOCAL_ONLY', error: '本机快照仅限本机回环访问' }, req)
        }
        const isSafeShortId = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) && !v.includes('..')
        const findMountedWorkspace = (wsId) => {
          const ws = registry.listWorkspaces().find((w) => w && String(w.id) === wsId)
          if (!ws || ws.mounted === false || !ws.path) return null
          try {
            return existsSync(ws.path) && statSync(ws.path).isDirectory() ? ws : null
          } catch {
            return null
          }
        }
        if (req.method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId') || ''
          const matterId = url.searchParams.get('matterId') || ''
          if (!isSafeShortId(workspaceId) || !isSafeShortId(matterId)) {
            return json(res, 400, { ok: false, code: 'INVALID_ID', error: '工作区或事项 ID 格式无效' }, req)
          }
          if (!findMountedWorkspace(workspaceId)) {
            return json(res, 404, { ok: false, code: 'WORKSPACE_NOT_MOUNTED', error: '工作区不存在或未挂载' }, req)
          }
          const rawVer = url.searchParams.get('version')
          let version
          if (rawVer !== null && rawVer !== '') {
            if (!/^[1-9]\d{0,8}$/.test(rawVer)) {
              return json(res, 400, { ok: false, code: 'INVALID_VERSION', error: '版本号须为正整数' }, req)
            }
            version = Number(rawVer)
          }
          const snapshot = gateway.continuity.read(workspaceId, matterId, version)
          const latest = version !== undefined ? gateway.continuity.read(workspaceId, matterId) : snapshot
          if (version !== undefined && !snapshot) {
            return json(res, 404, { ok: false, code: 'SNAPSHOT_NOT_FOUND', error: '指定版本的本机快照不存在' }, req)
          }
          return json(
            res,
            200,
            {
              ok: true,
              workspaceId,
              matterId,
              exists: Boolean(snapshot),
              latestVersion: latest ? latest.version : 0,
              snapshot: snapshot || null,
            },
            req,
          )
        }
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
        if (contentType !== 'application/json') {
          return json(res, 415, { ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', error: '写入仅支持 application/json' }, req)
        }
        const sameOriginValid = Boolean(originCheck && req.headers.origin === url.origin)
        if (originCheck === false || (!sameOriginValid && !authed)) {
          return json(res, 403, { ok: false, code: 'LOCAL_WRITE_AUTH_REQUIRED', error: '写入需要同源有效 Origin 或鉴权凭据' }, req)
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch {
          return json(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是有效 JSON' }, req)
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { ok: false, code: 'INVALID_INPUT', error: '请求体必须为 JSON 对象' }, req)
        }
        const workspaceId = body.workspaceId
        const matterId = body.matterId
        if (!isSafeShortId(workspaceId) || !isSafeShortId(matterId)) {
          return json(res, 400, { ok: false, code: 'INVALID_ID', error: '工作区或事项 ID 格式无效' }, req)
        }
        if (!findMountedWorkspace(workspaceId)) {
          return json(res, 404, { ok: false, code: 'WORKSPACE_NOT_MOUNTED', error: '工作区不存在或未挂载' }, req)
        }
        const evidence = body.evidence === undefined ? [] : body.evidence
        const restrictions = body.restrictions === undefined ? [] : body.restrictions
        const crossWsRe = /(?:^|[\s"'`([{|,;，；、。：（）「」『』【】《》“”‘’])(?:ws|workspace):([^:\s/\\,;，；、。：（）「」『』【】《》“”‘’]+):/giu
        const hasCrossWs = (v) => {
          if (typeof v !== 'string') return false
          for (const m of v.matchAll(crossWsRe)) {
            if (m[1] !== workspaceId) return true
          }
          return false
        }
        if ((Array.isArray(restrictions) && restrictions.some(hasCrossWs)) || (Array.isArray(evidence) && evidence.some(hasCrossWs))) {
          return json(res, 403, { ok: false, code: 'CROSS_WORKSPACE_REFERENCE', error: '禁止跨工作区引用' }, req)
        }
        const saved = gateway.continuity.save({
          workspaceId,
          matterId,
          expectedVersion: body.expectedVersion,
          summary: body.summary,
          next: body.next,
          evidence,
          restrictions,
        })
        if (!saved.ok) {
          const errMap = {
            VERSION_CONFLICT: [409, '快照版本已更新，请重新读取后再保存'],
            RESTRICTION_REMOVAL: [409, '已有约束条件不可删除或丢失'],
            CROSS_WORKSPACE_REFERENCE: [403, '禁止跨工作区引用'],
            FORBIDDEN_CREDENTIAL: [400, '内容不可包含敏感凭据'],
            FORBIDDEN_ABSOLUTE_PATH: [400, '内容不可包含本机绝对路径'],
            CONTENT_TOO_LARGE: [413, '快照内容超出长度限制'],
            INVALID_VERSION: [400, '版本号无效'],
          }
          const [status, error] = errMap[saved.code] || [400, '快照参数无效']
          return json(res, status, { ok: false, code: saved.code || 'INVALID_INPUT', error }, req)
        }
        const snapshot = gateway.continuity.read(workspaceId, matterId, saved.version)
        return json(
          res,
          200,
          {
            ok: true,
            workspaceId,
            matterId,
            version: saved.version,
            latestVersion: saved.version,
            snapshot,
          },
          req,
        )
      }

      return json(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      return json(res, 500, { ok: false, error: String((err && err.message) || err) })
    }
  })

  // Recover only the original bound bytes. Re-evaluate the same read guard
  // even when the provider finished while the HTTP service was unavailable.
  function recoverReadTurn(row){
    const a=localReceipts?.attempt(row.run), pid=row.provider
    if(!a||!localReceipts.current(a)||a.worker!=='Gemini'||a.auto_review!==1||
       a.session!==row.session||controlTower.archivedIds.has(a.root)||
       controlTowerTurnBindings.has(a.session))return
    const s=store.getSession(a.session)
    if(s?.state?.dispatchId!==row.dispatch||s.accessMode!=='read'||!['starting','running'].includes(s.state.phase)||
       store.db.prepare('SELECT status FROM ct_runs WHERE id=?').get(a.run)?.status!=='running')return
    const msg=store.db.prepare("SELECT steps_json FROM messages WHERE id=? AND session_id=? AND role='agent' AND who='Gemini'").get(row.message,a.session)
    const prompt=store.db.prepare("SELECT content FROM messages WHERE session_id=? AND role='user' ORDER BY rowid DESC LIMIT 1").get(a.session)?.content
    if(!msg||!prompt)return
    const last=localReceipts.facts(a.run).at(-1)
    // A cold start may resume only a durably proven pre-send wait on
    // the explicitly authorized correction, never an uncertain active call.
    if(pid===null&&last?.phase==='dispatch_requested'&&a.rework_sid&&s.externalSid===a.rework_sid){
      const w=store.db.prepare(`SELECT w.ordinal FROM ct_unsent_wait w JOIN ct_plan_rework_once p ON p.run=?
        WHERE w.run=? AND w.dispatch=? AND w.claimed=0 AND w.due<=? AND p.expires>? AND p.prompt=?
        AND w.ordinal BETWEEN 1 AND 3 ORDER BY w.ordinal DESC LIMIT 1`).get(a.root,a.run,row.dispatch,Date.now(),Date.now(),prompt)
      if(!w||!launchLocalReceiptReview||registry.getWorkspaceContext(a.workspace)?.path!==s.sourceCwd)return
      const acquired=taskGraph._inTransaction(()=>{
        if(!store.db.prepare('UPDATE ct_unsent_wait SET claimed=1 WHERE run=? AND dispatch=? AND ordinal=? AND claimed=0').run(a.run,row.dispatch,w.ordinal).changes)return false
        store.db.prepare('DELETE FROM ct_readonly_pending WHERE run=? AND detached=1 AND dispatch=?').run(a.run,row.dispatch)
        return true
      })
      if(!acquired)return
      controlTowerTurnBindings.set(a.session,{runId:a.run,taskId:a.task,workspaceId:a.workspace,agent:a.worker,settled:false})
      startTurn(a.session,prompt,{mode:'control-tower-dispatch',resumeWait:{message:row.message,ordinal:w.ordinal}})
      return
    }
    if(!Number.isSafeInteger(pid)||pid<=0)return
    const options={stateDir:effectiveGeminiTasksDir,activePid:pid,maxObservationAgeMs:Infinity}
    if(!['dispatch_requested','native_acknowledged'].includes(last?.phase))return
    const proof=localReceiptGeminiEvidence(a,{...options,mode:'delivery'})
    if(!proof){
      const live=localReceiptGeminiEvidence(a,{...options,mode:'intake'})
      if(live&&last.phase==='dispatch_requested')localReceipts.native(a,{nativeSid:live.nativeSid,nativeReceiptId:live.nativeReceiptId})
      if(!live&&last.phase==='native_acknowledged')localReceiptGeminiEvidence(a,{...options,mode:'seal',filename:last.nativeReceiptId+'-'+pid+'.json'})
      return
    }
    if(last.phase==='native_acknowledged'&&(last.nativeSid!==proof.nativeSid||last.nativeReceiptId!==proof.nativeReceiptId))return
    const allowed=allowedBoundGeminiProtocolFiles({workspacePath:s.sourceCwd,witness:proof,
      briefText:prompt,requestStartedAt:row.started})
    const prefix='.gemini-task/'+proof.nativeReceiptId+'/'
    if(!allowed.has(prefix+'brief.md')||!allowed.has(prefix+'result.md'))return
    const snap=JSON.parse(row.snapshot),after=takeDirectorySnapshot(s.sourceCwd)
    snap.entries=new Map(snap.entries)
    if(snap.mode!==after.mode||snap.entries.has(prefix+'result.md'))return
    const violations=diffSnapshots(snap,after).filter(f=>!allowed.has(f)||snap.entries.has(f))
    const summary=proof.artifact.toString('utf8').replace(/\s*DONE\s*$/,'').trim()
    const verified=localReceiptGeminiEvidence(a,{...options,mode:'delivery'})
    if(!summary||proof.outputVersion!==verified?.outputVersion||proof.nativeSid!==verified.nativeSid||
       proof.nativeReceiptId!==verified.nativeReceiptId)return
    let guardId=null
    const fact=taskGraph._inTransaction(()=>{
      if(!localReceipts.current(a)||store.getSession(a.session)?.state.dispatchId!==row.dispatch)throw Error('STALE_TURN')
      if(violations.length)guardId=store.createApproval({sessionId:a.session,workspaceId:a.workspace,agent:a.worker,
        kind:'readonly_review',title:'离线期间目录发生变化，待复核',detail:violations.slice(0,12).join(', ')}).id
      const res=taskGraph.recordEvent({runId:a.run,taskId:a.task,type:'delivered',source:'control-tower-lifecycle',
        summary:summary.slice(0,260),artifacts:[prefix+'result.md']})
      if(!res.ok||res.staleRunIgnored||res.deduplicated)throw Error('STALE_DELIVERY')
      const result=localReceipts.delivery(a,res.eventId,guardId?null:{...proof,verifiedProviderPid:pid},
        guardId?'断线期间检测到目录变更，待核对。':summary,{guardId,heldSha:guardId?proof.artifactSha256:null})
      if(!result)throw Error('UNBOUND_DELIVERY')
      const steps=JSON.parse(msg.steps_json)
      steps.push({op:'OBSERVE',target:'断线恢复',detail:'核实原生回执 '+proof.nativeReceiptId+'，未重发'})
      store.updateMessage(row.message,{content:summary,steps,traceMeta:'已从原生交付恢复'})
      const {state}=reduceSessionEvent(s.state,{type:'TURN_COMPLETED',dispatchId:row.dispatch})
      store.updateSessionState(a.session,state,{liveStep:guardId?'断线恢复 · 需复核':'断线恢复 · 已交付',externalSid:proof.nativeSid})
      store.db.prepare('DELETE FROM ct_readonly_pending WHERE run=?').run(a.run)
      return result
    })
    if(!guardId)startReceiptReview(a,fact,proof)
    broadcast('controlTower.updated',{reason:'receipt_reconnected',workspaceId:a.workspace,runId:a.root})
    broadcast('conversation.listChanged',{workspaceId:a.workspace,sessionId:a.session})
  }
  let recoveryTimer
  function reconnect(){
    if(closing||!localReceipts)return
    const pending=store.db.prepare('SELECT * FROM ct_readonly_pending WHERE detached=1 AND started>?').all(Date.now()-86400000)
    for(const row of pending)try{recoverReadTurn(row)}catch{ /* An unbound delivery stays unknown. */ }
    if(pending.length)recoveryTimer=setTimeout(reconnect,3000).unref()
  }
  const runReceiptSupervision=(now=Date.now())=>receiptFlowJournal.checkLongGemini({
    now,stateDir:effectiveGeminiTasksDir,
    workspacePathFor:(id)=>registry.getWorkspaceContext(id)?.path||null,
  })
  let receiptSupervisionTimer
  return {
    server,
    store,
    registry,
    ontothinkBridge,
    runtime,
    t3Bridge: runtime.t3Bridge,
    gateway,
    feishu,
    sessionImporter,
    rayaBrain,
    pipelineRunner,
    orchEngine,
    homeSteward,
    watcher,
    taskGraph,
    controlTower,
    // Private host-only injection surface. Never map these callbacks to a generic POST.
    enrollReceiptFlow: (envelope) => receiptFlowJournal.enroll(envelope),
    observeReceiptFlow: (envelope) => receiptFlowJournal.append(envelope),
    getReceiptFlowActionContext: (id,lane) => receiptFlowJournal.currentActionContext(id,lane),
    applyReceiptOwnerAction: (id,env) => receiptFlowJournal.applyOwnerAction(id,env),
    runReceiptSupervision,
    getReceiptFlowTechnicalContext: (id) => receiptFlowJournal.currentTechnicalContext(id),
    geminiManualWatcher,
    scheduler,
    apiToken,
    recoveredSessions,
    recoveredOrchDispatches,
    listen: () =>
      new Promise((resolve) => {
        server.listen(port, host, () => {
          if (enableWatcher && !disableWatchers) {
            watcher.start()
            controlTower.start()
            geminiManualWatcher.start()
            receiptSupervisionTimer=setInterval(()=>{try{runReceiptSupervision()}catch{/* observer never owns the bridge */}},60_000)
            receiptSupervisionTimer.unref?.()
          }
          reconnect()
          if(localReceipts)for(const {run} of store.db.prepare(
            'SELECT run FROM ct_plan_rework_once WHERE outcome IS NULL AND expires>?').all(Date.now()))schedulePlanCorrection(run)
          resolve({ host, port: server.address().port })
        })
      }),
    close: async () => {
      closing=true
      clearTimeout(recoveryTimer)
      if(receiptSupervisionTimer)clearInterval(receiptSupervisionTimer)
      scheduler.stop()
      watcher.stop()
      controlTower.stop()
      geminiManualWatcher.stop()
      await feishu.stop()
      for (const sid of [...(runtime.activeChildren?.keys?.() || [])]) {
        rejectSessionPermissionWaiters(sid, 'server_closing')
        const cb=controlTowerTurnBindings.get(sid)
        if(cb?.fresh){
          // Stop this local observer on operator shutdown; never signal native Gemini, re-dispatch, or invent a cancellation.
          cb.closingFresh=true;const cur=store.getSession(sid),{state}=reduceSessionEvent(cur.state,{type:'REQUIRE_ACTION',kind:'question'})
          store.updateSessionState(sid,state,{liveStep:'桥接退出，原生状态待查，不重派'})
          await runtime.abort(sid,300);store.clearActiveProcess(sid);continue
        }
        if(runtime.isOrdinaryPassive?.(sid)!==true)settleControlTowerTurn(sid, { type: 'cancelled', summary: '服务关闭中止任务', endMarker:'raya-service-close' })
        await runtime.abort(sid, 300)
      }
      if (runtime.t3Bridge && typeof runtime.t3Bridge.close === 'function') {
        runtime.t3Bridge.close()
      }
      for (const res of sseClients) res.end()
      sseClients.clear()
      await new Promise((resolve) => server.close(() => resolve()))
      store.close()
    },
  }
}

// 直接运行 `node src/server.mjs` 时启动监听
export const createWoAgentServer = createRayaServer

// Main entry and isolated end-to-end launcher share the exact default gate wiring.
export function createRayaMainServer(options={}, makeHost=makeRegistrationGate){
  const port=Number(options.port??process.env.RAYA_PORT??process.env.WOAGENT_PORT??8790)
  // Do not start the gate on a public/noncanonical listener or unknown assigned port.
  const host=options.host??process.env.RAYA_HOST??process.env.WOAGENT_HOST??'127.0.0.1'
  const makeOrdinaryWatchGate=host==='127.0.0.1'&&Number.isInteger(port)&&port>0&&port<=65535
    ? db=>makeHost({db,origin:'http://127.0.0.1:'+port})
    : null
  return createRayaServer({...options,host,port,makeOrdinaryWatchGate,enableDispatchPreflight:true})
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  // Optional owner-installed protected, one-case bootstrap. No config means
  // no socket or extra authority; a bad config cannot unlock any enrolled case.
  let localPilot = null
  try { localPilot = loadLocalDotTechnicalPilot() }
  catch (e) { console.warn('[raya] optional local technical pilot stayed off:',e?.code||'CONFIG_UNAVAILABLE') }
  let ordinary=null,ownerBridge=null
  try{
    const port=Number(process.env.RAYA_PORT||process.env.WOAGENT_PORT||8790)
    ordinary=loadOrdinaryTechnicalBootstrap({baseAuthority:localPilot?.authority||null,expectedOrigin:'http://127.0.0.1:'+port})
  }catch(e){console.warn('[raya] optional ordinary technical receipts stayed off:',e?.code||'CONFIG_UNAVAILABLE')}
  const delegatedRead=delegateReadAuthority({getMembership:()=>ordinary?.localMembership()})
  const launchReview=process.env.RAYA_LOCAL_DSH_REVIEW==='verified-profile-v1'
    ? input=>{const run=makeRayaDshReviewLauncher({registry:app.runtime.agentRegistry,killGroup:killProcessGroup})
      if(!run){input.onFailure?.({stage:'launcher',disposition:'not_sent'});throw new Error('RAYA_DSH_REVIEW_PROFILE_UNAVAILABLE')}
      return run(input)}
    : null
  const app = createRayaMainServer({autoImportOnStart:true,delegatedRead,launchLocalReceiptReview:launchReview,
    receiptFlowAuthority:ordinary?.authority||localPilot?.authority||null,
    receiptOwnerActionAuthorizer:(cmd,p)=>ownerBridge?.authorize(cmd,p)||null})
  if(ordinary){
    try{ordinary.bindApp(app)}
    catch(e){console.warn('[raya] optional ordinary technical receipts stayed off:',e?.code||'BIND_REFUSED');ordinary=null}
  }
  if(ordinary){
    try{ownerBridge=loadReceiptOwnerActions({getEnrollment:()=>ordinary.localMembership()});ownerBridge?.bindApp(app)}
    catch(e){console.warn('[raya] optional private owner actions stayed off:',e?.code||'CONFIG_UNAVAILABLE');ownerBridge=null}
  }
  if(localPilot) {
    try{localPilot.bindApp(app)}
    catch(e){console.warn('[raya] optional local technical pilot stayed off:',e?.code||'BIND_REFUSED');localPilot=null}
  }
  app.listen().then(async ({ host, port }) => {
    if(localPilot) {
      try{await localPilot.listen()}
      catch(e){console.warn('[raya] optional local technical pilot stayed off:',e?.code||'LOCAL_SOCKET_REFUSED')}
    }
    if(ordinary){
      try{await ordinary.listen()}
      catch(e){console.warn('[raya] optional ordinary technical receipts stayed off:',e?.code||'LOCAL_SOCKET_REFUSED')}
    }
    if(ordinary?.isReady()&&ownerBridge){
      try{await ownerBridge.listen()}
      catch(e){console.warn('[raya] optional private owner actions stayed off:',e?.code||'LOCAL_SOCKET_REFUSED')}
    }
    try {
      const imp = app.sessionImporter.importAll({ limitPerSource: 40 })
      console.log(`[raya-core] auto-imported ${imp.imported || 0} real local sessions`)
    } catch { /* ignore */ }
    app.scheduler.start()
    const fsStatus = await app.feishu.start()
    console.log(
      `[raya-core] v1.1.0 listening on http://${host}:${port} (mobile: /m, feishu: ${fsStatus.connected ? 'connected' : fsStatus.reason})`,
    )
  })
  let stopping=false
  const stop = async () => {
    if(stopping)return
    stopping=true
    await Promise.allSettled([ownerBridge?.close(),ordinary?.close(),localPilot?.close()])
    await app.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
