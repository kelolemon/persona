import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appServer } from '../lib/app-server.js'

function fake(respond) {
  const peer = new EventEmitter(); peer.calls = []; peer.replies = []; peer.closed = false
  peer.call = async (method, params) => { peer.calls.push({ method, params }); return respond(method, params) }
  peer.notify = () => {}; peer.reply = (id, result) => peer.replies.push({ id, result }); peer.reject = (id, message) => peer.replies.push({ id, error: message })
  peer.close = () => { peer.closed = true; peer.emit('disconnect') }
  return peer
}
const thread = { id: 'original', name: 'Existing conversation', updatedAt: 10, status: { type: 'idle' }, turns: [] }
test('closing during startup closes the pending provider and cannot create a conversation afterwards', async () => {
  let release, started
  const initialized = new Promise(resolve => { started = resolve })
  const peer = fake(m => m === 'initialize' ? new Promise(resolve => { release = resolve; started() }) : { thread })
  const api = appServer({ id: 'provider', args: [] }, {}, { connect: async () => peer })
  const creating = api.create({ cwd: '/assistant' })
  await initialized; api.stop(); assert.equal(peer.closed, true)
  release({})
  await assert.rejects(creating, /stopped/)
  assert.equal(peer.calls.some(c => c.method === 'thread/start'), false)
})
function setup(respond, hooks = {}) {
  const peer = fake(respond), api = appServer({ id: 'provider', command: 'configured-cli', args: [], paged_history: false }, hooks, { connect: async () => peer })
  return { peer, api }
}
test('listing follows every page and never resumes a viewed conversation', async () => {
  const { api, peer } = setup((m, p) => m === 'initialize' ? {} : m === 'thread/list' ? { data: [{ ...thread, id: p.cursor ? 'second' : 'first' }], nextCursor: p.cursor ? null : 'page2' } : { thread })
  assert.deepEqual((await api.list()).map(s => s.id), ['first', 'second'])
  await api.read('original')
  assert.equal(peer.calls.filter(c => c.method === 'thread/resume').length, 0)
  api.stop()
})
test('model discovery keeps native selectors, effective default and all visible pages without creating a thread', async () => {
  const { api, peer } = setup((m, p) => {
    if (m === 'model/list') return p.cursor ? { data: [{ id: 'native-b', model: 'upstream-b', displayName: 'Model B', supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }], nextCursor: null }
      : { data: [{ id: 'native-a', model: 'upstream-a', displayName: 'Model A', isDefault: true }, { id: 'hidden', model: 'hidden', hidden: true }], nextCursor: 'page2' }
    if (m === 'config/read') return { config: { model: 'upstream-b', model_reasoning_effort: 'high', api_key: 'must-not-leave-native-config' } }
    return {}
  })
  const catalog = await api.models({ refresh: true })
  assert.deepEqual(catalog.map(m => m.id), ['native-a', 'native-b'])
  assert.equal(catalog[0].default, false); assert.equal(catalog[1].default, true)
  assert.deepEqual(catalog[1].aliases, ['upstream-b']); assert.deepEqual(catalog[1].efforts, ['high'])
  assert.equal(catalog[1].default_effort, 'high')
  assert.equal(JSON.stringify(catalog).includes('must-not-leave'), false)
  assert.equal(peer.calls.some(c => c.method === 'thread/start'), false)
  assert.ok(peer.calls.filter(c => c.method === 'model/list').every(c => c.params.forceRefresh === true))
  api.stop()
})
test('a running turn is steered using its exact turn id', async () => {
  const { api, peer } = setup(m => m === 'initialize' ? {} : m === 'thread/read' ? { thread: { ...thread, turns: [{ id: 'active-turn', status: 'inProgress', items: [] }] } } : {})
  await api.send('original', { text: 'Follow up' })
  const steer = peer.calls.find(c => c.method === 'turn/steer')
  assert.equal(steer.params.expectedTurnId, 'active-turn')
  assert.equal(steer.params.threadId, 'original')
  assert.equal(peer.calls.some(c => c.method === 'turn/start'), false)
  api.stop()
})
test('persisted turn failures remain visible when history is read by a different process', async () => {
  const { api } = setup(m => m === 'thread/read' ? { thread: { ...thread, turns: [{ id: 'failed-turn', status: 'failed', items: [{ id: 'input', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] }], error: { message: 'The selected model is unavailable' } }] } } : {})
  const result = await api.read('original')
  assert.equal(result.meta.status, 'offline')
  assert.equal(result.items.at(-1).kind, 'notice')
  assert.equal(result.items.at(-1).text, 'The selected model is unavailable')
  api.stop()
})
test('failed steering never falls back to another turn', async () => {
  const { api, peer } = setup(m => {
    if (m === 'thread/read') return { thread: { ...thread, turns: [{ id: 'active', status: 'inProgress', items: [] }] } }
    if (m === 'turn/steer') throw new Error('lost reply')
    return {}
  })
  await assert.rejects(api.send('original', { text: 'Steer' }), /lost reply/)
  assert.equal(peer.calls.some(c => c.method === 'turn/start'), false)
  api.stop()
})
test('tool approvals retain the provider request identity and default to decline', async () => {
  let card
  const { api, peer } = setup(m => m === 'thread/start' ? { thread } : {}, { ask: async c => { card = c; return { dismiss: true } } })
  await api.create({})
  peer.emit('request', { id: 17, method: 'item/commandExecution/requestApproval', params: { threadId: 'original', command: 'example' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(card.session_id, 'original')
  assert.deepEqual(peer.replies[0], { id: 17, result: { decision: 'decline' } })
  peer.emit('request', { id: 18, method: 'unknown/tool', params: { threadId: 'original' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(peer.replies[1].error)
  api.stop()
})
test('a newly created thread receives its first turn before any history read', async () => {
  const { api, peer } = setup(m => {
    if (m === 'thread/start') return { thread }
    if (m === 'thread/read') throw new Error('history has not been materialized')
    if (m === 'turn/start') return { turn: { id: 'first-turn' } }
    return {}
  })
  await api.create({}); await api.send('original', { text: 'First message' })
  assert.equal(peer.calls.some(c => c.method === 'thread/read'), false)
  assert.equal(peer.calls.filter(c => c.method === 'turn/start').length, 1); api.stop()
})
test('a native read-only start must acknowledge its sandbox before a prompt can run', async () => {
  const { api, peer } = setup(m => m === 'thread/start' ? { thread, sandbox: { type: 'workspaceWrite' } } : {})
  await assert.rejects(api.create({ native_options: { sandbox: 'read-only' } }), e => e.code === 'readonly_unsupported')
  assert.equal(peer.calls.some(c => c.method === 'turn/start'), false)
  api.stop()
})
test('read-only continuation never falls back to an unconstrained external input queue', async () => {
  const peer = fake(m => m === 'thread/read' ? { thread: { ...thread, turns: [{ id: 'external-turn', status: 'inProgress', items: [] }] } } : {})
  let queued = false
  const api = appServer({ id: 'provider', args: [], paged_history: false, external_queue: { command: 'native-input', args: [] } }, {}, { connect: async () => peer, queue: async () => { queued = true } })
  await assert.rejects(api.send('original', { text: 'Read status', native_options: { sandboxPolicy: { type: 'readOnly', networkAccess: false } } }), e => e.code === 'readonly_unsupported')
  assert.equal(queued, false)
  api.stop()
})
test('paginated history requests full items from every turn page', async () => {
  const peer = fake((m, p) => {
    if (m === 'thread/read') return { thread }
    if (m === 'thread/turns/list') {
      assert.equal(p.itemsView, 'full')
      return { data: [{ id: p.cursor || 'first', items: [{ id: p.cursor || 'first', type: 'agentMessage', text: p.cursor ? 'Older reply' : 'First reply' }] }], nextCursor: p.cursor ? null : 'second' }
    }
    return {}
  })
  const api = appServer({ id: 'provider' }, {}, { connect: async () => peer })
  assert.deepEqual((await api.read('original')).items.map(i => i.id), ['first', 'second']); api.stop()
})
test('an externally owned active turn uses its configured native queue without resuming it', async () => {
  const peer = fake(m => m === 'thread/read' ? { thread: { ...thread, turns: [{ id: 'external-turn', status: 'inProgress', items: [] }] } } : {})
  const messages = []
  const api = appServer({ id: 'provider', paged_history: false, external_queue: { command: 'native-cli', args: ['queue', '{id}', '{text}'] } }, {}, { connect: async () => peer, queue: async (id, params) => { messages.push({ id, text: params.text }); return { queued: true } } })
  assert.deepEqual(await api.send('original', { text: 'Follow up' }), { queued: true })
  assert.deepEqual(messages, [{ id: 'original', text: 'Follow up' }])
  assert.equal(peer.calls.some(c => ['thread/resume', 'turn/start', 'turn/steer'].includes(c.method)), false); api.stop()
})
test('native ownership can route input when persisted history has not yet recorded the running turn', async () => {
  const peer = fake(m => m === 'thread/read' ? { thread } : {})
  let queued = false
  const api = appServer({ id: 'provider', paged_history: false, external_queue: { command: 'native-cli', args: ['queue', '{id}', '{text}'] } }, {}, { connect: async () => peer, ownerAlive: async () => true, queue: async () => { queued = true; return { queued: true } } })
  assert.deepEqual(await api.send('original', { text: 'Follow up' }), { queued: true })
  assert.equal(queued, true); assert.equal(peer.calls.some(c => c.method === 'thread/resume'), false); api.stop()
})
