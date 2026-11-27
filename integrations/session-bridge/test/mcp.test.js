import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { createAssistantMcp } from '../lib/mcp.js'

const post = (route, message, signal) => fetch(route.url, { method: 'POST', headers: { Authorization: `Bearer ${route.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(message), signal })
const request = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params })
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function fixture(t, call) {
  const mcp = createAssistantMcp({ tools: async s => [{ name: `tool-${s.id}`, inputSchema: { type: 'object' } }], call })
  t.after(() => mcp.stop()); return mcp
}

test('MCP credentials, inventory and calls belong to one worker route', async t => {
  const calls = [], mcp = fixture(t, async (s, name, args) => { calls.push({ id: s.id, name, args }); return { content: [{ type: 'text', text: s.id }] } })
  const a = await mcp.allocate({ id: 'a' }), b = await mcp.allocate({ id: 'b' })
  assert.equal((await post({ url: b.url, token: a.token }, request(1, 'tools/call'))).status, 401)
  const inventory = await (await post(a, request(2, 'tools/list'))).json()
  assert.equal(inventory.result.tools[0].name, 'tool-a')
  const value = await (await post(b, request(3, 'tools/call', { name: 'tool-b', arguments: { hello: 'b' } }))).json()
  assert.equal(value.result.content[0].text, 'b')
  assert.deepEqual(calls, [{ id: 'b', name: 'tool-b', args: { hello: 'b' } }])
  a.release()
  assert.equal((await post(a, request(4, 'tools/list'))).status, 404)
})

test('revoking a worker aborts its pending tool and preserves other routes', async t => {
  const started = deferred(), aborted = deferred(), mcp = fixture(t, async (s, name, args, signal) => {
    if (s.id === 'b') return { content: [] }
    started.resolve(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason) }, { once: true }))
  })
  const a = await mcp.allocate({ id: 'a' }), b = await mcp.allocate({ id: 'b' })
  const response = post(a, request(1, 'tools/call'))
  await started.promise; a.release(); await aborted.promise
  assert.equal((await (await response).json()).error.code, -32000)
  assert.equal((await (await post(b, request(2, 'tools/call'))).json()).result.isError, false)
})

test('an HTTP disconnect reaches the tool cancellation signal', async t => {
  const started = deferred(), aborted = deferred(), mcp = fixture(t, async (s, name, args, signal) => {
    started.resolve(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason) }, { once: true }))
  })
  const route = await mcp.allocate({ id: 'a' }), controller = new AbortController()
  const response = post(route, request(1, 'tools/call'), controller.signal)
  await started.promise; controller.abort(); await assert.rejects(response); await aborted.promise
})

test('the native stdio proxy routes tools and cancellation without replaying calls', async t => {
  const started = deferred(), aborted = deferred(), calls = [], mcp = fixture(t, async (s, name, args, signal) => {
    calls.push({ id: s.id, name, args })
    if (name !== 'wait') return { content: [{ type: 'text', text: 'native tool result' }] }
    started.resolve(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted.resolve(); reject(signal.reason) }, { once: true }))
  })
  const route = await mcp.allocate({ id: 'owned' })
  const child = spawn(process.execPath, [new URL('../mcp-proxy.mjs', import.meta.url).pathname], { env: { ...process.env, PERSONA_BRIDGE_MCP_URL: route.url, PERSONA_BRIDGE_MCP_TOKEN: route.token }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: child.stdout }), replies = new Map(), waiting = new Map()
  const receive = id => replies.has(id) ? Promise.resolve(replies.get(id)) : new Promise(r => waiting.set(id, r))
  lines.on('line', line => { const message = JSON.parse(line); replies.set(message.id, message); waiting.get(message.id)?.(message) })
  t.after(async () => { lines.close(); if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill(); await exit } })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  send(request(1, 'initialize'))
  assert.equal((await receive(1)).result.serverInfo.name, 'persona')
  send(request(2, 'tools/call', { name: 'read', arguments: { value: 7 } }))
  assert.equal((await receive(2)).result.content[0].text, 'native tool result')
  send(request(3, 'tools/call', { name: 'wait' })); await started.promise
  send(request(3, 'tools/call', { name: 'wait' }))
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } })
  await aborted.promise; assert.equal((await receive(3)).error.code, -32000)
  assert.deepEqual(calls.map(c => c.name), ['read', 'wait'])
  route.release(); send(request(4, 'tools/call', { name: 'read' }))
  assert.equal((await receive(4)).error.code, -32000)
  assert.equal(calls.length, 2)
})
