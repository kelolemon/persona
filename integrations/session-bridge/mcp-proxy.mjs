#!/usr/bin/env node
// A native desktop MCP process forwards through one authenticated Assistant route.
import { createInterface } from 'node:readline'

const endpoint = new URL(process.env.PERSONA_BRIDGE_MCP_URL || '')
const token = process.env.PERSONA_BRIDGE_MCP_TOKEN
if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || !token)
  throw new Error('MCP proxy needs its authenticated loopback route')
const controller = new AbortController()
const pending = new Map()
const lines = createInterface({ input: process.stdin })
const write = message => { if (!controller.signal.aborted) process.stdout.write(JSON.stringify(message) + '\n') }
lines.on('line', async line => {
  let message, request
  try {
    if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error('request too large')
    message = JSON.parse(line)
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw new Error('invalid request')
    if (message.method === 'notifications/cancelled') { pending.get(message.params?.requestId)?.abort(); return }
    if (message.id !== undefined && pending.has(message.id)) return
    request = new AbortController()
    if (message.id !== undefined) pending.set(message.id, request)
    const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message), signal: AbortSignal.any([controller.signal, request.signal]), redirect: 'error' })
    if (message.id === undefined) return
    if (!response.ok) throw new Error('bridge unavailable')
    const reply = await response.json()
    if (reply.jsonrpc !== '2.0' || reply.id !== message.id) throw new Error('invalid reply')
    write(reply)
  } catch {
    if (message?.id !== undefined) write({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Assistant MCP bridge request was not acknowledged' } })
  } finally { if (request && pending.get(message?.id) === request) pending.delete(message.id) }
})
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { controller.abort(); lines.close() })
lines.on('close', () => controller.abort())
