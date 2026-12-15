#!/usr/bin/env node
// 视觉门禁：确保 :root 主题定义块之外 0 处裸写 hex 颜色
import { readFileSync } from 'node:fs'

const file = process.argv[2] || 'public/index.html'
const html = readFileSync(file, 'utf8')
const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(html)
if (!styleMatch) {
  console.log('[check-visual] PASS (no <style>)')
  process.exit(0)
}
const css = styleMatch[1]
// 剥离 :root[...] { ... } 语义 Token 声明块
const stripped = css.replace(/:root\[[^\]]*\]\s*\{[\s\S]*?\}/g, '')
const bareHex = stripped.match(/#[0-9a-fA-F]{3,8}\b/g) || []
if (bareHex.length > 0) {
  console.error(`[check-visual] FAIL: 检出 ${bareHex.length} 处裸写 hex:`, [...new Set(bareHex)])
  process.exit(1)
}
console.log(`[check-visual] PASS: ${file} 0 处裸写 hex 违例`)
