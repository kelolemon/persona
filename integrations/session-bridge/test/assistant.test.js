import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAssistantBridge, assistantPolicy } from '../lib/assistant.js'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'

const PROFILE = { id: 'local', name: 'Local CLI', type: 'app-server', assistant: true, command: 'local-cli', args: ['app-server'], env: { SHARED_CONFIG: 'base' } }
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'assistant-bridge-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const node = await startFakeNode(t, { tools: [{ name: 'read_status', description: 'Read status', input_schema: { type: 'object', properties: { value: { type: 'string' } } } }] })
  node.callTool = async p => ({ content: [{ type: 'text', text: `status:${p.args.value}` }], is_error: false })
  const records = new Map(), workers = []
  const factory = (profile, hooks) => {
    const worker = { profile, hooks, calls: [],
      async create(p) { this.calls.push({ method: 'create', params: p }); hooks.process(1000 + workers.length); const id = `native-${workers.length}`; records.set(id, { id, title: 'Assistant', updated_at: new Date().toISOString(), items: [] }); return records.get(id) },
      async resume(id) { this.calls.push({ method: 'resume', id }); hooks.process(1000 + workers.length) },
      async read(id) { const r = records.get(id); return { meta: r, items: r.items } },
      async send(id, p) { this.calls.push({ method: 'send', id, params: p }); records.get(id).items.push({ id: `message-${this.calls.length}`, seq: records.get(id).items.length + 1, role: 'user', kind: 'text', text: p.text }) },
      async modes(id, p) { this.calls.push({ method: 'modes', id, params: p }) },
      async interrupt() { return { settled: true } }, stop() { hooks.process(0) },
    }
    workers.push(worker); return worker
  }
  const bridge = createAssistantBridge(PROFILE, { stateDir: directory, providerFactory: factory,
    readerFactory: () => ({ read: async id => ({ meta: records.get(id), items: records.get(id).items }), stop() {} }),
    runtimeOptions: { socketPath: node.path, refreshMs: 0 } })
  t.after(() => bridge.stop()); await bridge.start(); await node.ready
  return { directory, node, bridge, records, workers, factory }
}
test('assistant registration advertises only the dedicated launcher and environment contract', async t => {
  const { node } = await fixture(t)
  assert.equal(node.hello.caps.assistant, true)
  assert.equal(node.hello.caps.assistant_environment, true)
  assert.equal(node.hello.caps.readonly, true)
  assert.equal(node.hello.caps.supervision_policy, undefined)
  assert.equal(node.hello.launchers[0].assistant_for, 'session-bridge-local')
})
test('assistant startup has no prompt and each conversation gets a dedicated environment', async t => {
  const { bridge, workers } = await fixture(t)
  const a = await bridge.driver.start({ assistant: true, cwd: join(tmpdir(), 'first-assistant'), env: { PERSONA_SPACE: 'one' } })
  const b = await bridge.driver.start({ assistant: true, cwd: join(tmpdir(), 'second-assistant'), env: { PERSONA_SPACE: 'two' } })
  assert.notEqual(a.session.session_id, b.session.session_id)
  assert.equal(workers.length, 2)
  assert.equal(workers[0].profile.env.PERSONA_SPACE, 'one')
  assert.equal(workers[1].profile.env.PERSONA_SPACE, 'two')
  assert.equal(PROFILE.env.PERSONA_SPACE, undefined)
  assert.equal(workers[0].calls[0].params.prompt, undefined)
  assert.ok(workers[0].profile.args.some(arg => arg.startsWith('mcp_servers.persona.url=')))
  assert.notEqual(workers[0].profile.env.PERSONA_BRIDGE_MCP_TOKEN, workers[1].profile.env.PERSONA_BRIDGE_MCP_TOKEN)
  await assert.rejects(bridge.driver.start({ cwd: '/ordinary' }), /assistant start/)
})
test('user text and hidden context are separate and retransmission does not duplicate a turn', async t => {
  const { bridge, workers } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant' })
  const p = { session_id: session.session_id, assistant: true, text: 'Hello', context: '<persona-context>private snapshot</persona-context>', mode: 'plan', client_msg_id: 'one' }
  await bridge.driver.send(p); await bridge.driver.send(p)
  const sent = workers[0].calls.filter(c => c.method === 'send')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].params.text, 'Hello')
  assert.equal(sent[0].params.native_options.additionalContext.persona.value, p.context)
  assert.deepEqual(sent[0].params.native_options.sandboxPolicy, { type: 'readOnly', networkAccess: false })
  const items = await bridge.driver.items({ session_id: session.session_id, limit: 10 })
  assert.equal(items.items[0].text, 'Hello')
})
test('tool calls retain assistant identity and cannot escape to another native thread', async t => {
  const { bridge, workers, node } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant' })
  const s = bridge.sessions.get(session.session_id)
  const response = await workers[0].hooks.tool({ threadId: s.native, namespace: 'persona', tool: 'read_status', arguments: { value: 'ok' } })
  assert.deepEqual(response, { success: true, contentItems: [{ type: 'inputText', text: 'status:ok' }] })
  assert.equal(node.toolCalls[0].session_id, session.session_id)
  assert.equal(node.toolCalls[0].assistant, true)
  await assert.rejects(workers[0].hooks.tool({ threadId: 'ordinary', namespace: 'persona', tool: 'read_status', arguments: {} }), /another conversation/)
  await assert.rejects(workers[0].hooks.tool({ threadId: s.native, namespace: 'persona', tool: 'missing', arguments: {} }), /not available/)
})
test('plan mode cannot write memory and reads do not create missing directories', async t => {
  const { bridge, workers, directory } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant', permission_mode: 'plan' })
  const s = bridge.sessions.get(session.session_id); s.memoryDir = join(directory, 'missing-memory')
  const call = (tool, args) => workers[0].hooks.tool({ threadId: s.native, namespace: 'persona', tool, arguments: args })
  assert.equal((await call('memory_read', { path: 'note.md' })).contentItems[0].text, '')
  await assert.rejects(readFile(join(s.memoryDir, 'note.md')), { code: 'ENOENT' })
  await assert.rejects(call('memory_write', { path: 'note.md', content: 'text' }), /plan mode/)
  s.mode = 'default'; await call('memory_write', { path: 'note.md', content: 'text' })
  assert.equal(await readFile(join(s.memoryDir, 'note.md'), 'utf8'), 'text')
  await assert.rejects(call('memory_write', { path: '../outside', content: 'text' }), /outside/)
  const outside = join(directory, 'outside'); await mkdir(outside); await symlink(outside, join(s.memoryDir, 'link'))
  await assert.rejects(call('memory_write', { path: 'link/escape.md', content: 'text' }), /outside/)
})
test('closing retains history and the next worker uses the newest environment', async t => {
  const { bridge, workers } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant', env: { PERSONA_SPACE: 'old' } })
  await bridge.driver.send({ session_id: session.session_id, assistant: true, text: 'one' })
  workers[0].hooks.streamEnd(bridge.sessions.get(session.session_id).native)
  await bridge.driver.close({ session_id: session.session_id })
  const items = await bridge.driver.items({ session_id: session.session_id, limit: 10 })
  assert.equal(items.items[0].text, 'one'); assert.equal(workers.length, 1)
  await bridge.driver.send({ session_id: session.session_id, assistant: true, text: 'two', env: { PERSONA_SPACE: 'new' } })
  assert.equal(workers.length, 2)
  assert.equal(workers[1].profile.env.PERSONA_SPACE, 'new')
  assert.equal(workers[1].calls[0].method, 'resume')
})
test('permission policies retain the requested read-only and full-access boundaries', () => {
  assert.equal(assistantPolicy('plan').sandboxPolicy.type, 'readOnly')
  assert.equal(assistantPolicy('default', '/memory').approvalPolicy, 'untrusted')
  assert.deepEqual(assistantPolicy('auto', '/memory').sandboxPolicy.writableRoots, ['/memory'])
  assert.equal(assistantPolicy('bypassPermissions').sandboxPolicy.type, 'dangerFullAccess')
  assert.throws(() => assistantPolicy('unknown'), /unsupported/)
})
