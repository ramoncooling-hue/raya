// 00-LLMWiki 知识回写通道（严格 propose-only：只写 proposals/ 提案目录，严禁直接覆盖 wiki/ 正式页）
import { existsSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import path from 'node:path'

function sanitizeSlug(title) {
  return String(title || 'untitled')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'proposal'
}

export function resolveProposalsDir({ docsRoot, proposalsDir } = {}) {
  if (proposalsDir) return proposalsDir
  if (process.env.RAYA_WIKI_PROPOSALS_DIR) return process.env.RAYA_WIKI_PROPOSALS_DIR
  const root = docsRoot || ''
  const preferred = path.join(root, '00-LLMWiki', 'LLM wiki', 'proposals')
  const alt = path.join(root, 'LLMWiki', 'LLM wiki', 'proposals')
  if (existsSync(path.dirname(preferred))) return preferred
  if (existsSync(path.dirname(alt))) return alt
  return preferred
}

export function writeWikiProposal({
  docsRoot,
  proposalsDir,
  workspaceId = '02',
  sessionId = '',
  agent = 'Raya',
  title,
  summary,
  evidence = [],
  targetPage = '',
}) {
  const cleanTitle = String(title || '').trim()
  const cleanSummary = String(summary || '').trim()
  if (!cleanTitle || !cleanSummary) {
    return { ok: false, code: 'invalid_proposal', error: '提案 title 与 summary 不能为空' }
  }

  const dir = resolveProposalsDir({ docsRoot, proposalsDir })
  // 硬红线：禁止写入正式 wiki/ 目录
  const normalized = path.resolve(dir)
  if (normalized.endsWith(`${path.sep}wiki`) || normalized.includes(`${path.sep}wiki${path.sep}`)) {
    return { ok: false, code: 'propose_only_violation', error: '安全红线拦截：严禁直接写入 wiki/ 正式目录，仅允许写 proposals/' }
  }

  mkdirSync(normalized, { recursive: true })
  const now = new Date()
  const dateTag = now.toISOString().slice(0, 10).replace(/-/g, '')
  const filename = `${dateTag}_${workspaceId}_${sanitizeSlug(cleanTitle)}.md`
  const finalPath = path.join(normalized, filename)
  const tmpPath = path.join(normalized, `.${filename}.tmp.${process.pid}.${Date.now()}`)

  const evidenceLines = Array.isArray(evidence) && evidence.length
    ? evidence.map((e) => `- \`${e}\``).join('\n')
    : '- （无附加文件路径）'

  const content = [
    '---',
    'status: proposed',
    'write_back_policy: propose-only',
    `workspace: "${workspaceId}"`,
    `session_id: "${sessionId}"`,
    `agent: "${agent}"`,
    targetPage ? `target_page: "${targetPage}"` : null,
    `created_at: "${now.toISOString()}"`,
    '---',
    '',
    `# 知识提案：${cleanTitle}`,
    '',
    '## 结论摘要',
    '',
    cleanSummary,
    '',
    '## 证据与来源路径',
    '',
    evidenceLines,
    '',
    '> 本文由 Raya `propose-only` 通道自动生成，需人工审核准入并过冲突闸门后方可合入 `wiki/` 正式页。',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n')

  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, finalPath)
  return { ok: true, policy: 'propose-only', path: finalPath, filename }
}
