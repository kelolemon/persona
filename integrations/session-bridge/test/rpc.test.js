import test from 'node:test'
import assert from 'node:assert/strict'
import { JsonRpc, websocket } from '../lib/rpc.js'

test('desktop frames omit the JSON-RPC version field', async () => {
  let frame
  class MockSocket extends EventTarget {
    constructor() { super(); setImmediate(() => this.dispatchEvent(new Event('open'))) }
    send(value) {
      frame = JSON.parse(value)
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: frame.id, result: { value: 'ready' } }) }))
    }
    close() { this.dispatchEvent(new Event('close')) }
  }
  const rpc = await websocket('ws://localhost/devtools/page/test', { WebSocket: MockSocket })
  assert.deepEqual(await rpc.call('Runtime.evaluate', {}), { value: 'ready' })
  assert.equal(frame.jsonrpc, undefined); rpc.close()
})
test('disconnect rejects pending writes as unknown without replaying them', async () => {
  const frames = [], rpc = new JsonRpc(frame => frames.push(frame))
  const request = rpc.call('turn/start', { threadId: 'original' })
  rpc.disconnect()
  await assert.rejects(request, e => e.data.delivered === 'unknown')
  assert.equal(frames.length, 1)
})
