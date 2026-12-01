// Real node validation and tool ownership, with synthetic providers and an isolated Persona home.
// PERSONAD=<personad binary> node integrations/session-bridge/e2e/node.mjs
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { startNode, until } from '../../runtime-sdk/testing/node-harness.mjs'
import { createSessionBridge } from '../lib/runtime.js'
import { createAssistantBridge } from '../lib/assistant.js'

if (!process.env.PERSONAD) throw new Error('set PERSONAD to a personad executable')
const node = await startNode({ personad: process.env.PERSONAD })
const stateDir = join(node.home, 'bridge-state'), rows = new Map(), records = new Map()
const provider = {
  async list() { return [...rows.values()] },
  async read(id) { return { meta: rows.get(id), items: rows.get(id).items } },
  async create(p) { assert.equal(p.native_options.sandbox, 'read-only'); const row = { id: 'native/chat:with punctuation', status: 'done', items: [] }; rows.set(row.id, row); return row },
  async send(id, p) { assert.equal(p.native_options.sandboxPolicy.type, 'readOnly'); rows.get(id).items.push({ id: randomUUID(), seq: rows.get(id).items.length + 1, role: 'user', kind: 'text', text: p.text }) },
  async modes() {},
  stop() {},
}
const ordinary = createSessionBridge({ id: 'ordinary', name: 'Synthetic native service', type: 'app-server' }, { stateDir, provider, runtimeOptions: { socketPath: node.runtimeSocket } })
let suppliedContext = '', suppliedPolicy = ''
const assistants = createAssistantBridge({ id: 'native-client', name: 'Synthetic app server', type: 'app-server', assistant: { supervision: true }, command: 'unused', args: [] }, {
  stateDir, runtimeOptions: { socketPath: node.runtimeSocket },
  readerFactory: () => ({ read: async id => ({ meta: records.get(id), items: records.get(id).items }), models: async () => [{ id: 'native-picked', name: 'Native model', resolved: 'UPSTREAM_MODEL', default: true }], stop() {} }),
  providerFactory: (profile, hooks) => ({
    async create(p) { assert.equal(p.model, 'UPSTREAM_MODEL'); const meta = { id: `native-${randomUUID()}`, cwd: p.cwd, model: p.model, items: [] }; records.set(meta.id, meta); return meta },
    async read(id) { return { meta: records.get(id), items: records.get(id).items } },
    async resume() {}, async modes() {}, async interrupt() { return { settled: true } }, stop() {},
    async send(id, p) {
      assert.equal(p.native_options.model, 'UPSTREAM_MODEL')
      suppliedContext = p.native_options?.additionalContext?.persona?.value || ''
      assert.equal(p.native_options.additionalContext.persona_supervision.kind, 'application')
      suppliedPolicy = p.native_options.additionalContext.persona_supervision.value
      const record = records.get(id)
      record.items.push({ id: randomUUID(), seq: record.items.length + 1, role: 'user', kind: 'text', text: p.text })
      const url = JSON.parse(profile.args.find(a => a.startsWith('mcp_servers.persona.url=')).slice('mcp_servers.persona.url='.length))
      const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${profile.env.PERSONA_BRIDGE_MCP_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_probe', arguments: {} } }) })
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.equal(result.result.content[0].text, 'NODE_SCOPED_TOOL_READY')
      record.items.push({ id: randomUUID(), seq: record.items.length + 1, role: 'assistant', kind: 'text', text: 'Assistant ready' })
      hooks.streamEnd(id)
    },
  }),
})
node.assistantContext = () => '<persona-context>NODE_CONTEXT_PROBE</persona-context>'
node.assistantTools = [{ name: 'bridge_probe', description: 'Read test status', input_schema: { type: 'object', properties: {} } }]
node.callTool = () => ({ content: [{ type: 'text', text: 'NODE_SCOPED_TOOL_READY' }], is_error: false })
try {
  await ordinary.start(); await assistants.start()
  await until('both launchers registered', async () => (await node.call('launchers.list')).launchers?.some(l => l.name === 'session-bridge-native-client-assistant' && l.assistant), 20_000)
  const catalog = await node.call('launchers.models', { name: 'session-bridge-native-client-assistant', purpose: 'assistant' })
  assert.equal(catalog.models[0].id, 'native-picked')
  const created = await node.call('session.start', { launcher: 'session-bridge-ordinary', cwd: '/work', prompt: 'Original user text', permission_mode: 'plan' })
  const id = created.session.session_id
  assert.ok((await node.call('sessions.list')).sessions.some(s => s.session_id === id))
  assert.equal((await node.call('session.items', { session_id: id, limit: 10 })).items[0].text, 'Original user text')
  const { session_id: assistantId } = await node.call('assistant.send', { launcher: 'session-bridge-native-client-assistant', cwd: join(node.home, '.persona', 'assistant'), text: 'Hello assistant', model: 'native-picked', permission_mode: 'plan', supervision_instructions: 'NODE_SUPERVISION_PROBE', origin_known: true })
  const row = (await node.call('sessions.list')).sessions.find(s => s.session_id === assistantId)
  assert.equal(row.agent, 'session-bridge-native-client-assistant')
  assert.equal(row.cwd, join(node.home, '.persona', 'assistant'))
  assert.equal(row.permission_mode, 'plan')
  assert.ok(['native-picked', 'UPSTREAM_MODEL'].includes(row.model))
  assert.ok(suppliedContext.includes('NODE_CONTEXT_PROBE'))
  assert.equal(suppliedPolicy, 'NODE_SUPERVISION_PROBE')
  assert.equal(row.capabilities.supervision_policy, true)
  assert.equal(node.toolCalls[0].session_id, assistantId)
  assert.equal(node.toolCalls[0].assistant, true)
  assert.equal((await node.call('session.items', { session_id: assistantId, limit: 10 })).items[0].text, 'Hello assistant')
  await until('assistant idle before role change', async () => (await node.call('sessions.list')).sessions.find(s => s.session_id === assistantId)?.status === 'done', 10_000)
  await node.call('assistant.send', { session_id: assistantId, cwd: join(node.home, '.persona', 'assistant'), text: 'Ordinary assistant request', model: 'native-picked', supervision_instructions: '', origin_known: true })
  assert.match(suppliedPolicy, /supervision is inactive/)
  console.log('real node bridge e2e: PASS (native IDs, Assistant creation, hidden context, scoped tools, supervision policy and demotion)')
} finally {
  await assistants.stop(); await ordinary.stop(); await node.stopAndWait()
}
