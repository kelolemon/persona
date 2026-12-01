import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAssistantBridge, assistantPolicy } from '../lib/assistant.js'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { RpcError } from '../../runtime-sdk/index.js'

const PROFILE = { id: 'local', name: 'Local CLI', type: 'app-server', assistant: true, command: 'local-cli', args: ['app-server'], env: { SHARED_CONFIG: 'base' } }
async function fixture(t, { supervision = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'assistant-bridge-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const node = await startFakeNode(t, { tools: [{ name: 'read_status', description: 'Read status', input_schema: { type: 'object', properties: { value: { type: 'string' } } } }] })
  node.callTool = async p => ({ content: [{ type: 'text', text: `status:${p.args.value}` }], is_error: false })
  const records = new Map(), workers = [], control = { baseline: 'Existing native instructions.', failResume: false, failSend: false }
  const factory = (profile, hooks) => {
    const worker = { profile, hooks, calls: [],
      async create(p) { this.calls.push({ method: 'create', params: p }); hooks.process(1000 + workers.length); const id = `native-${workers.length}`; records.set(id, { id, title: 'Assistant', updated_at: new Date().toISOString(), items: [] }); return records.get(id) },
      async resume(id, params) { this.calls.push({ method: 'resume', id, params }); if (control.failResume) throw new Error('instruction application failed'); hooks.process(1000 + workers.length) },
      async read(id) { const r = records.get(id); return { meta: r, items: r.items } },
      async send(id, p) { this.calls.push({ method: 'send', id, params: p }); if (control.failSend) throw new RpcError('native policy was refused', 'assistant_supervision_runtime'); records.get(id).items.push({ id: `message-${this.calls.length}`, seq: records.get(id).items.length + 1, role: 'user', kind: 'text', text: p.text }) },
      async modes(id, p) { this.calls.push({ method: 'modes', id, params: p }) },
      async interrupt() { return { settled: true } }, stop() { hooks.process(0) },
    }
    workers.push(worker); return worker
  }
  const profile = { ...PROFILE, assistant: supervision ? { supervision: true } : PROFILE.assistant, ...(supervision ? { start: { developerInstructions: control.baseline } } : {}) }
  const bridge = createAssistantBridge(profile, { stateDir: directory, providerFactory: factory,
    readerFactory: () => ({ read: async id => ({ meta: records.get(id), items: records.get(id).items }),
      models: async () => [{ id: 'native-default', name: 'Native Default', default: true, resolved: 'upstream-default', aliases: ['upstream-default'] }, { id: 'native-second', name: 'Native Second', resolved: 'upstream-second' }], stop() {} }),
    runtimeOptions: { socketPath: node.path, refreshMs: 0 } })
  t.after(() => bridge.stop()); await bridge.start(); await node.ready
  return { directory, node, bridge, records, workers, factory, control, profile }
}
test('assistant registration advertises only the dedicated launcher and environment contract', async t => {
  const { node } = await fixture(t)
  assert.equal(node.hello.caps.assistant, true)
  assert.equal(node.hello.caps.assistant_environment, true)
  assert.equal(node.hello.caps.models, true)
  assert.equal(node.hello.caps.model, true)
  assert.equal(node.hello.caps.readonly, true)
  assert.equal(node.hello.caps.supervision_policy, undefined)
  assert.equal(node.hello.launchers[0].assistant_for, 'session-bridge-local')
  assert.equal(node.hello.launchers[0].model, 'native-default')
})
test('the model picker returns native choices and selected models reach both new and existing assistants', async t => {
  const { bridge, node, workers } = await fixture(t)
  const catalog = await node.peer.call('launchers.models', { launcher: 'session-bridge-local-assistant', refresh: true })
  assert.deepEqual(catalog.models.map(m => m.id), ['native-default', 'native-second'])
  assert.equal(workers.length, 0)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant', model: 'native-second' })
  assert.equal(workers[0].calls[0].params.model, 'upstream-second')
  await bridge.driver.modes({ session_id: session.session_id, model: 'native-default', effort: 'high' })
  assert.equal(workers[0].calls.at(-1).params.model, 'upstream-default')
  assert.equal(workers[0].calls.at(-1).params.effort, 'high')
  assert.equal((await bridge.driver.listSessions())[0].model, 'upstream-default')
  await bridge.driver.send({ session_id: session.session_id, assistant: true, text: 'hello', model: 'upstream-default' })
  assert.equal(workers[0].calls.at(-1).params.native_options.model, 'upstream-default')
  await assert.rejects(bridge.driver.modes({ session_id: session.session_id, model: 'native-second' }), e => e.code === 'busy')
})
test('assistant startup has no prompt and each conversation gets a dedicated environment', async t => {
  const { bridge, workers } = await fixture(t)
  const a = await bridge.driver.start({ assistant: true, cwd: join(tmpdir(), 'first-assistant'), env: { PERSONA_SPACE: 'one' } })
  const b = await bridge.driver.start({ assistant: true, cwd: join(tmpdir(), 'second-assistant'), env: { PERSONA_SPACE: 'two' } })
  assert.notEqual(a.session.session_id, b.session.session_id)
  assert.match(a.session.session_id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  assert.equal(workers.length, 2)
  assert.equal(workers[0].profile.env.PERSONA_SPACE, 'one')
  assert.equal(workers[1].profile.env.PERSONA_SPACE, 'two')
  assert.equal(PROFILE.env.PERSONA_SPACE, undefined)
  assert.equal(workers[0].calls[0].params.prompt, undefined)
  assert.ok(workers[0].profile.args.some(arg => arg.startsWith('mcp_servers.persona.url=')))
  assert.notEqual(workers[0].profile.env.PERSONA_BRIDGE_MCP_TOKEN, workers[1].profile.env.PERSONA_BRIDGE_MCP_TOKEN)
  await assert.rejects(bridge.driver.start({ cwd: '/ordinary' }), /assistant start/)
})
test('a replaced worker cannot clear its successor or route tools through it', async t => {
  const { bridge, workers } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant' })
  const s = bridge.sessions.get(session.session_id), old = workers[0]
  await bridge.driver.close({ session_id: s.id })
  await bridge.driver.send({ session_id: s.id, assistant: true, text: 'new turn' })
  const current = s.worker, pid = s.pid
  old.hooks.process(0); old.hooks.streamEnd(s.native); old.hooks.disconnected()
  assert.equal(s.worker, current); assert.equal(s.pid, pid); assert.equal(s.busy, true)
  await assert.rejects(async () => old.hooks.tool({ threadId: s.native, namespace: 'persona', tool: 'read_status', arguments: { value: 'old' } }), /replaced/)
  assert.equal(old.hooks.mcpApproval({ threadId: s.native, serverName: 'persona', _meta: { tool_name: 'read_status' } }), false)
})
test('legacy assistant metadata migrates without changing native history or delivery receipts', async t => {
  const { bridge, directory } = await fixture(t)
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant' })
  const s = bridge.sessions.get(session.session_id), native = s.native
  const legacy = s.id.replace('sb-local-assistant-', 'local:assistant-')
  s.receiptId = legacy
  const message = { session_id: s.id, assistant: true, text: 'delivered once', client_msg_id: 'legacy-send' }
  await bridge.driver.send(message); await bridge.stop()
  const path = join(directory, 'local-assistant-sessions.json'), data = JSON.parse(await readFile(path, 'utf8'))
  data[0].id = legacy; await writeFile(path, JSON.stringify(data))
  bridge.sessions.clear(); await bridge.start()
  const restored = (await bridge.driver.listSessions())[0]
  assert.equal(restored.session_id, session.session_id)
  assert.equal(bridge.sessions.get(restored.session_id).native, native)
  await bridge.driver.send(message)
  assert.equal((await bridge.driver.items({ session_id: restored.session_id, limit: 10 })).items.length, 1)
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
test('supervision is opt-in and native policy refusal leaves the user input undelivered', async t => {
  const disabled = await fixture(t)
  await assert.rejects(disabled.bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review task evidence.' }), e => e.code === 'assistant_supervision_runtime')
  assert.equal(disabled.workers.length, 0)
  const enabled = await fixture(t, { supervision: true })
  assert.equal(enabled.node.hello.caps.supervision_policy, true)
  const { session } = await enabled.bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review task evidence.' })
  enabled.control.failSend = true
  await assert.rejects(enabled.bridge.driver.send({ assistant: true, session_id: session.session_id, text: 'Must not execute' }), e => e.code === 'assistant_supervision_runtime')
  assert.equal((await enabled.bridge.driver.items({ session_id: session.session_id, limit: 10 })).items.length, 0)
})
test('supervisor policy uses an authoritative native field, preserves account instructions and isolates conversations', async t => {
  const { bridge, workers, control } = await fixture(t, { supervision: true })
  const a = (await bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review A.' })).session.session_id
  const b = (await bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review B.' })).session.session_id
  await bridge.driver.send({ assistant: true, session_id: a, text: 'My request', context: 'Current context.' })
  await bridge.driver.send({ assistant: true, session_id: b, text: 'Other request' })
  assert.equal(workers[0].profile.start.developerInstructions, control.baseline)
  assert.equal(workers[1].profile.start.developerInstructions, control.baseline)
  assert.equal(PROFILE.start, undefined)
  const sentA = workers[0].calls.at(-1).params, sentB = workers[1].calls.at(-1).params
  assert.equal(sentA.text, 'My request')
  assert.deepEqual(sentA.native_options.additionalContext.persona_supervision, { kind: 'application', value: 'Review A.' })
  assert.equal(sentA.native_options.additionalContext.persona.value, 'Current context.')
  assert.equal(sentB.native_options.additionalContext.persona_supervision.value, 'Review B.')
  assert.equal((await bridge.driver.items({ session_id: a, limit: 10 })).items[0].text, 'My request')
})
test('busy policy changes fail; idle changes and explicit demotion apply without changing the native conversation', async t => {
  const { bridge, workers } = await fixture(t, { supervision: true })
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant', model: 'native-second', permission_mode: 'plan', supervision_instructions: 'Review A.' })
  const s = bridge.sessions.get(session.session_id), native = s.native
  await bridge.driver.send({ assistant: true, session_id: s.id, text: 'First', supervision_instructions: 'Review A.', memory_dir: '/memory' })
  await assert.rejects(bridge.driver.send({ assistant: true, session_id: s.id, text: 'Second', supervision_instructions: 'Review B.' }), e => e.code === 'busy')
  assert.equal(workers[0].calls.filter(c => c.method === 'send').length, 1)
  workers[0].hooks.streamEnd(native)
  await bridge.driver.send({ assistant: true, session_id: s.id, text: 'Second', supervision_instructions: 'Review B.' })
  assert.equal(s.native, native)
  assert.equal(workers[0].calls.at(-1).params.native_options.additionalContext.persona_supervision.value, 'Review B.')
  assert.equal(workers[0].calls.at(-1).params.native_options.sandboxPolicy.type, 'readOnly')
  assert.equal(s.model, 'upstream-second'); assert.equal(s.memoryDir, '/memory')
  workers[0].hooks.streamEnd(native)
  await bridge.driver.send({ assistant: true, session_id: s.id, text: 'Ordinary request', supervision_instructions: '' })
  assert.match(workers[0].calls.at(-1).params.native_options.additionalContext.persona_supervision.value, /earlier Persona supervision instructions and roles are revoked/)
  workers[0].hooks.streamEnd(native)
  await bridge.driver.close({ session_id: s.id })
  assert.equal(s.supervisionInstructions, ''); assert.equal(s.worker, null)
  await bridge.driver.send({ assistant: true, session_id: s.id, text: 'After close' })
  assert.match(workers[1].calls.at(-1).params.native_options.additionalContext.persona_supervision.value, /supervision is inactive/)
})
test('a native refusal rolls policy back; acknowledged retries update role metadata without repeating user input', async t => {
  const { bridge, workers, control } = await fixture(t, { supervision: true })
  const { session } = await bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review A.' })
  const s = bridge.sessions.get(session.session_id)
  const message = { assistant: true, session_id: s.id, text: 'Once', client_msg_id: 'once', supervision_instructions: 'Review A.' }
  await bridge.driver.send(message); workers[0].hooks.streamEnd(s.native)
  control.failSend = true
  await assert.rejects(bridge.driver.send({ ...message, client_msg_id: 'new', supervision_instructions: 'Review B.' }), e => e.code === 'assistant_supervision_runtime')
  assert.equal(s.supervisionInstructions, 'Review A.')
  control.failSend = false
  await bridge.driver.send({ ...message, supervision_instructions: 'Review B.' })
  assert.equal(s.supervisionInstructions, 'Review B.')
  assert.equal((await bridge.driver.items({ session_id: s.id, limit: 10 })).items.length, 1)
})
test('a new companion restores persisted policy before the next native turn', async t => {
  const f = await fixture(t, { supervision: true })
  const { session } = await f.bridge.driver.start({ assistant: true, cwd: '/assistant', supervision_instructions: 'Review A.' })
  await f.bridge.stop()
  const restored = createAssistantBridge(f.profile, { stateDir: f.directory, providerFactory: f.factory,
    readerFactory: () => ({ read: async id => ({ meta: f.records.get(id), items: f.records.get(id).items }), stop() {} }),
    runtimeOptions: { socketPath: f.node.path, refreshMs: 0 } })
  t.after(() => restored.stop()); await restored.start(); await until('restored runtime ready', () => restored.runtime.ready)
  const s = restored.sessions.get(session.session_id)
  assert.equal(s.supervisionInstructions, 'Review A.')
  await restored.driver.send({ assistant: true, session_id: s.id, text: 'After restart or compaction' })
  assert.equal(f.workers[1].calls.at(-1).params.native_options.additionalContext.persona_supervision.value, 'Review A.')
  f.workers[1].hooks.streamEnd(s.native)
  await restored.driver.send({ assistant: true, session_id: s.id, text: 'Ordinary assistant', supervision_instructions: '' })
  const records = JSON.parse(await readFile(join(f.directory, 'local-assistant-sessions.json'), 'utf8'))
  assert.equal(records[0].supervisionInstructions, '')
})
