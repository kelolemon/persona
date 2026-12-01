import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionBridge } from '../lib/runtime.js'
import { Ledger } from '../lib/ledger.js'
import { RpcError } from '../../runtime-sdk/index.js'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'

async function temporary(t) { const dir = await mkdtemp(join(tmpdir(), 'session-bridge-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }
function provider() {
  const rows = new Map([['existing', { id: 'existing', title: 'Existing', status: 'done', can_send: true }]])
  const histories = new Map([['existing', [{ id: 'first', seq: 1, role: 'assistant', kind: 'text', text: 'Earlier answer', ts: new Date(0).toISOString() }]]])
  return { rows, histories, sends: [], creates: 0, list: async () => [...rows.values()], read: async id => ({ meta: rows.get(id), items: histories.get(id) }),
    async send(id, params) { this.sends.push({ id, params }) }, async create() { this.creates++; const row = { id: 'new', title: 'New', status: 'done', can_send: true }; rows.set('new', row); histories.set('new', []); return row }, stop() {} }
}
test('existing history, original-id continuation and first-message deduplication through runtime.sock', async t => {
  const stateDir = await temporary(t), node = await startFakeNode(t), api = provider()
  const bridge = createSessionBridge({ id: 'provider', name: 'Configured provider', type: 'http' }, { stateDir, provider: api, runtimeOptions: { socketPath: node.path, refreshMs: 0 } })
  t.after(() => bridge.stop()); await bridge.start(); await node.ready
  await until('session inventory', () => node.last('runtime.sessions'))
  const items = await node.peer.call('session.items', { session_id: 'provider:existing', limit: 10 })
  assert.equal(items.items[0].text, 'Earlier answer')
  const msg = { session_id: 'provider:existing', text: 'Follow up', client_msg_id: 'same-message' }
  await node.peer.call('session.send', msg); await node.peer.call('session.send', msg)
  assert.equal(api.sends.length, 1); assert.equal(api.sends[0].id, 'existing')
  const start = { launcher: 'session-bridge-provider', prompt: 'First message', client_msg_id: 'same-start' }
  const created = (await node.peer.call('session.start', start)).session.session_id
  assert.match(created, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  assert.equal((await node.peer.call('session.items', { session_id: created, limit: 10 })).items.length, 0)
  await node.peer.call('session.start', start)
  assert.equal(api.creates, 1); assert.equal(api.sends.length, 2)
  await assert.rejects(node.peer.call('session.send', { session_id: 'other:existing', text: 'Wrong provider' }), /another provider/)
})
test('provider IDs with punctuation remain stable, isolated and accepted by node session validation', async t => {
  const stateDir = await temporary(t), api = provider(), id = 'chat/with:punctuation/中文?tab=one'
  api.rows.set(id, { id, status: 'done', can_send: true }); api.histories.set(id, [])
  const profile = { id: 'p'.repeat(64), name: 'Provider', type: 'http' }
  let bridge = createSessionBridge(profile, { stateDir, provider: api }); await bridge.refresh()
  const key = (await bridge.driver.listSessions())[1].session_id
  assert.match(key, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  await bridge.driver.send({ session_id: key, text: 'one' }); assert.equal(api.sends.at(-1).id, id)
  await bridge.stop()
  bridge = createSessionBridge(profile, { stateDir, provider: api }); t.after(() => bridge.stop()); await bridge.refresh()
  assert.ok((await bridge.driver.listSessions()).some(s => s.session_id === key))
  await bridge.driver.send({ session_id: key, text: 'two' }); assert.equal(api.sends.at(-1).id, id)
})
test('delivery receipts survive a companion restart', async t => {
  const stateDir = await temporary(t), api = provider(), p = { id: 'provider', name: 'Provider', type: 'http' }
  let bridge = createSessionBridge(p, { stateDir, provider: api }); await bridge.refresh()
  const msg = { session_id: 'provider:existing', text: 'one', client_msg_id: 'durable-message' }
  await bridge.driver.send(msg); await bridge.stop()
  bridge = createSessionBridge(p, { stateDir, provider: api }); t.after(() => bridge.stop()); await bridge.refresh(); await bridge.driver.send(msg)
  assert.equal(api.sends.length, 1)
})
test('unknown delivery survives restart and blocks an automatic resend', async t => {
  const dir = await temporary(t), path = join(dir, 'receipts.json'); let calls = 0
  await assert.rejects(new Ledger(path).run('send', { text: 'one' }, async () => { calls++; throw new RpcError('lost ack', 'delivery_unknown', { delivered: 'unknown' }) }))
  await assert.rejects(new Ledger(path).run('send', { text: 'one' }, async () => { calls++ }), e => e.data.delivered === 'unknown')
  assert.equal(calls, 1)
})
test('provider read-only state is enforced before sending', async t => {
  const stateDir = await temporary(t), api = provider(); api.rows.get('existing').can_send = false
  const bridge = createSessionBridge({ id: 'provider', name: 'Provider', type: 'http' }, { stateDir, provider: api }); t.after(() => bridge.stop())
  await assert.rejects(bridge.driver.send({ session_id: 'provider:existing', text: 'Follow up' }), e => e.code === 'read_only')
  assert.equal(api.sends.length, 0)
})
test('creation endpoints that already send the first message never send it twice', async t => {
  const stateDir = await temporary(t), api = provider(), original = api.create
  api.create = async function (p) { return { ...await original.call(this, p), first_message_sent: true } }
  const bridge = createSessionBridge({ id: 'provider', name: 'Provider', type: 'http' }, { stateDir, provider: api }); t.after(() => bridge.stop())
  await bridge.driver.start({ prompt: 'Already submitted', client_msg_id: 'start-once' })
  await bridge.driver.start({ prompt: 'Already submitted', client_msg_id: 'start-once' })
  assert.equal(api.creates, 1); assert.equal(api.sends.length, 0)
})

test('read-only app-server starts apply sandbox controls before the first prompt and retain them after restart', async t => {
  const stateDir = await temporary(t), api = provider(), creates = [], changes = []
  const create = api.create
  api.create = async p => { creates.push(p); return create.call(api, p) }
  api.modes = async (id, settings) => changes.push({ id, settings })
  const profile = { id: 'native', name: 'Native', type: 'app-server' }
  let bridge = createSessionBridge(profile, { stateDir, provider: api }); await bridge.refresh()
  const { session } = await bridge.driver.start({ prompt: 'Read status', permission_mode: 'plan' })
  assert.equal(creates[0].native_options.sandbox, 'read-only')
  assert.equal(api.sends[0].params.native_options.sandboxPolicy.type, 'readOnly')
  assert.equal(api.sends[0].params.text, 'Read status')
  assert.equal(session.permission_mode, 'plan')
  await bridge.stop()
  bridge = createSessionBridge(profile, { stateDir, provider: api }); t.after(() => bridge.stop()); await bridge.refresh()
  await bridge.driver.send({ session_id: session.session_id, text: 'Continue reading' })
  assert.equal(api.sends.at(-1).params.native_options.sandboxPolicy.type, 'readOnly')
  api.rows.get('new').status = 'working'
  await assert.rejects(bridge.driver.modes({ session_id: session.session_id, permission_mode: 'bypassPermissions' }), e => e.code === 'busy')
  assert.equal(changes.length, 0)
  api.rows.get('new').status = 'done'
  await bridge.driver.modes({ session_id: session.session_id, permission_mode: 'default' })
  assert.equal(changes[0].settings.sandboxPolicy.type, 'workspaceWrite')
})

test('uncontrolled backends refuse read-only creation before any message or conversation is submitted', async t => {
  const stateDir = await temporary(t), api = provider(), bridge = createSessionBridge({ id: 'http', name: 'HTTP', type: 'http' }, { stateDir, provider: api })
  t.after(() => bridge.stop())
  await assert.rejects(bridge.driver.start({ prompt: 'Read status', readonly: true }), e => e.code === 'readonly_unsupported')
  assert.equal(api.creates, 0); assert.equal(api.sends.length, 0)
})
test('unreadable permission metadata cannot silently turn a read-only session into a writable start', async t => {
  const stateDir = await temporary(t), api = provider(); api.modes = async () => {}
  await writeFile(join(stateDir, 'native-permissions.json'), '{invalid')
  const bridge = createSessionBridge({ id: 'native', name: 'Native', type: 'app-server' }, { stateDir, provider: api })
  t.after(() => bridge.stop())
  await assert.rejects(bridge.driver.start({ prompt: 'Read status', permission_mode: 'plan' }), e => e.code === 'readonly_unsupported')
  assert.equal(api.creates, 0); assert.equal(api.sends.length, 0)
})
