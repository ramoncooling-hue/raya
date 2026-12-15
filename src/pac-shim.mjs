#!/usr/bin/env node
// pac-shim.mjs — 救活已断连 PAC unix socket 的 WorkBuddy sidecar（对 /pac/resolve 返回 DIRECT）
import { existsSync, unlinkSync } from 'node:fs'
import net from 'node:net'

const sockPath = process.argv[2]
if (!sockPath) {
  console.error('usage: pac-shim.mjs <socket-path>')
  process.exit(1)
}

const respond = (socket, body, extraHeaders = {}) => {
  const headers = {
    'Content-Type': 'text/plain',
    'Content-Length': String(Buffer.byteLength(body)),
    'x-workbuddy-direct-lease-ms': '60000',
    Connection: 'close',
    ...extraHeaders,
  }
  const head = Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n')
  socket.end(`HTTP/1.1 200 OK\r\n${head}\r\n\r\n${body}`)
}

if (existsSync(sockPath)) {
  try { unlinkSync(sockPath) } catch { /* ignore */ }
}

const server = net.createServer((socket) => {
  socket.on('error', () => {})
  let buffer = ''
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const requestLine = buffer.slice(0, headerEnd).split('\r\n')[0] || ''
    const match = /^([A-Z]+)\s+(\S+)/.exec(requestLine)
    if (match) {
      if (match[1] === 'GET' && match[2].startsWith('/pac/resolve')) {
        respond(socket, 'DIRECT')
        return
      }
      respond(socket, '')
      return
    }
    socket.end()
  })
})

server.on('error', (error) => {
  console.error(String((error && error.message) || error))
  process.exit(1)
})

server.listen(sockPath, () => {
  console.log(`[raya pac-shim] listening ${sockPath}`)
})

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
