import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createNativeFetcher } from '../lib/native-fetch.js'

function peer({ identity = 'original-account', status = 200, body = 'native result', automatic = true } = {}) {
  const rpc = new EventEmitter(); rpc.requests = []
  rpc.respond = (id, event) => rpc.emit('notification', { method: 'Runtime.bindingCalled', params: { name: rpc.binding, payload: JSON.stringify({ id, ...event }) } })
  rpc.call = async (method, params) => {
    if (method === 'Runtime.addBinding') { rpc.binding = params.name; return {} }
    if (method !== 'Runtime.evaluate') return {}
    if (params.expression === 'nativeAccount()') return { result: { value: identity } }
    const start = params.expression.indexOf('const q=')
    if (start >= 0) {
      const request = JSON.parse(params.expression.slice(start + 'const q='.length, params.expression.indexOf(', emit=', start)))
      rpc.requests.push(request)
      rpc.emit('sent', request)
      if (automatic) queueMicrotask(() => {
        const emit = event => rpc.respond(request.id, event)
        emit({ kind: 'headers', status, headers: { 'content-type': 'text/plain' } })
        if (body) emit({ kind: 'chunk', data: Buffer.from(body).toString('base64') })
        emit({ kind: 'end' })
      })
    }
    return { result: { value: true } }
  }
  return rpc
}
const options = { origins: ['https://original.example'], accountExpression: 'nativeAccount()', accountId: 'original-account' }
test('native fetch preserves the original signing context and streams only the service response', async () => {
  const rpc = peer(), fetcher = createNativeFetcher(rpc, options)
  try {
    const response = await fetcher('https://original.example/chat', { method: 'POST', headers: { Authorization: 'never-forward', Cookie: 'never-forward', 'Content-Type': 'application/json' }, body: '{"message":"hello"}' })
    assert.equal(await response.text(), 'native result')
    assert.deepEqual(rpc.requests[0].headers, { 'content-type': 'application/json' })
    assert.equal(rpc.requests[0].body, '{"message":"hello"}')
  } finally { await fetcher.stop() }
})
test('an account switch or another origin is refused before sending data', async () => {
  const rpc = peer({ identity: 'different-account' }), fetcher = createNativeFetcher(rpc, options)
  try {
    await assert.rejects(fetcher('https://original.example/chat'), e => e.code === 'unauthorized')
    await assert.rejects(fetcher('https://other.example/chat'), e => e.code === 'invalid_input')
    assert.equal(rpc.requests.length, 0)
  } finally { await fetcher.stop() }
})
test('native no-content responses keep their status without creating an invalid response body', async () => {
  const fetcher = createNativeFetcher(peer({ status: 204, body: '' }), options)
  try { const response = await fetcher('https://original.example/stop'); assert.equal(response.status, 204); assert.equal(await response.text(), '') }
  finally { await fetcher.stop() }
})
test('cancelling a native write before acknowledgement preserves unknown delivery', async () => {
  const rpc = peer({ automatic: false }), fetcher = createNativeFetcher(rpc, options), controller = new AbortController()
  const sent = new Promise(resolve => rpc.once('sent', resolve))
  try {
    const response = fetcher('https://original.example/chat', { method: 'POST', body: 'hello', signal: controller.signal })
    await sent; controller.abort()
    await assert.rejects(response, error => error.code === 'delivery_unknown' && error.data?.delivered === 'unknown')
    assert.equal(rpc.requests.length, 1)
  } finally { await fetcher.stop() }
})
test('a renderer reload interrupts the active stream instead of leaving a turn pending', async () => {
  const rpc = peer({ automatic: false }), fetcher = createNativeFetcher(rpc, options)
  const sent = new Promise(resolve => rpc.once('sent', resolve))
  try {
    const pending = fetcher('https://original.example/chat', { method: 'POST' })
    const request = await sent
    rpc.respond(request.id, { kind: 'headers', status: 200, headers: {} })
    const response = await pending
    rpc.emit('notification', { method: 'Runtime.executionContextsCleared' })
    await assert.rejects(response.text(), error => error.code === 'delivery_unknown' && error.data?.delivered === 'unknown')
  } finally { await fetcher.stop() }
})
