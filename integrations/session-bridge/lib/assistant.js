import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { createRuntime, light, page, RpcError } from '../../runtime-sdk/index.js'
import { appServer } from './app-server.js'
import { fingerprint } from './map.js'
import { Ledger } from './ledger.js'
import { createAssistantMcp } from './mcp.js'
import { sameModel, nativeModel } from './models.js'

const MODES = new Set(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'])
const CLEARED_SUPERVISION = (await readFile(new URL('../prompts/supervision-cleared.txt', import.meta.url), 'utf8')).trim()
export function assistantPolicy(mode = 'default', memoryDir = '') {
  if (!MODES.has(mode)) throw new RpcError('unsupported assistant permission mode', 'invalid_input')
  const approvalPolicy = mode === 'bypassPermissions' ? 'never' : mode === 'auto' ? 'on-request' : 'untrusted'
  const sandboxPolicy = mode === 'plan' ? { type: 'readOnly', networkAccess: false }
    : mode === 'bypassPermissions' ? { type: 'dangerFullAccess' }
    : { type: 'workspaceWrite', networkAccess: mode !== 'auto', writableRoots: memoryDir ? [memoryDir] : [] }
  return { approvalPolicy, sandboxPolicy }
}
const MEMORY_TOOLS = [
  { type: 'function', name: 'memory_read', description: 'Read a relative note from the shared Persona memory directory.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } },
  { type: 'function', name: 'memory_write', description: 'Write a relative note in shared Persona memory. Unavailable in plan mode.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } },
]

export function createAssistantBridge(profile, options = {}) {
  if (profile.type !== 'app-server') throw new Error('an assistant backend must expose app-server tools and permission controls')
  const setting = typeof profile.assistant === 'object' ? profile.assistant : {}
  const supervision = setting.supervision === true
  const runtimeId = `session-bridge-${profile.id}-assistant`, sessions = new Map()
  const metadataPath = join(options.stateDir, `${profile.id}-assistant-sessions.json`)
  const ledger = new Ledger(join(options.stateDir, `${profile.id}-assistant-delivery.json`))
  const historyReader = (options.readerFactory ?? appServer)(profile)
  let rt, stopped = false, timer, saving = Promise.resolve()
  const name = setting.name || `${profile.name} Assistant`
  const launcher = { name: runtimeId, display_name: name, agent: runtimeId, model: setting.model || '', assistant_for: setting.assistant_for || `session-bridge-${profile.id}` }
  let catalog = []
  const clock = () => new Date().toISOString()
  const mcp = createAssistantMcp({
    tools: async s => (await inventory(s))[0].tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    call: async (s, name, args, signal) => {
      if (!sessions.has(s.id) || !s.worker || !s.native) throw new RpcError('assistant worker is not active', 'not_running')
      return invoke(s, name, args, signal)
    },
  })
  const prefix = `sb-${profile.id}-assistant-`
  const migratedId = id => id?.startsWith(`${profile.id}:assistant-`) ? prefix + id.slice(`${profile.id}:assistant-`.length) : id
  function get(id) { const s = sessions.get(migratedId(id)); if (!s) throw new RpcError('assistant conversation was not found', 'not_found'); return s }
  function policy(params, current = '') {
    const value = Object.hasOwn(params, 'supervision_instructions') ? params.supervision_instructions : current
    if (typeof value !== 'string' || Buffer.byteLength(value) > 128 * 1024 || value && !supervision)
      throw new RpcError('this backend cannot apply the requested supervision instructions', 'assistant_supervision_runtime')
    return value
  }
  function retire(s) {
    const previous = s.worker
    s.worker = null; s.route?.release(); s.route = null; s.pid = 0; s.busy = false; s.stream = ''
    rt.assistantPid(s.id, 0); previous?.stop()
  }
  function row(s) {
    return { session_id: s.id, title: s.title || name, cwd: s.cwd, model: s.model || undefined,
      status: s.failed ? 'offline' : s.busy ? 'working' : s.native ? 'done' : 'idle', updated_at: s.updated, started_at: s.created,
      permission_mode: s.mode, effort: s.effort || undefined, rev: Number.parseInt(fingerprint(s.items).slice(0, 12), 16), last_text: s.items.findLast(i => i.role === 'assistant' && i.kind === 'text')?.text ?? '',
      space_id: s.cwd, space_name: name, started_by_persona: true }
  }
  function save() {
    const data = [...sessions.values()].map(s => ({ id: s.id, receiptId: s.receiptId, native: s.native, cwd: s.cwd, mode: s.mode, memoryDir: s.memoryDir, model: s.model, effort: s.effort, title: s.title, created: s.created, updated: s.updated, failed: s.failed,
      supervisionInstructions: s.supervisionInstructions }))
    const job = saving.then(async () => {
      await mkdir(dirname(metadataPath), { recursive: true, mode: 0o700 })
      const temp = `${metadataPath}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify(data), { mode: 0o600 }); await rename(temp, metadataPath)
    })
    saving = job.catch(() => {}); return job
  }
  function state(record) { return { ...record, supervisionInstructions: record.supervisionInstructions ?? '', items: [], history: `${runtimeId}:${record.id}`, worker: null, busy: false, failed: record.failed === true, env: null, toolNames: new Set(), chain: Promise.resolve(), stream: '' } }
  async function inventory(s) {
    if (!rt.ready || !rt.hubConnected) throw new RpcError('Persona hub is unavailable', 'not_running')
    const tools = await rt.tools({ assistant: true, sessionId: s.id })
    s.toolNames = new Set(tools.map(t => t.name))
    return [{ type: 'namespace', name: 'persona', description: 'Persona assistant tools. Use these tools for Persona actions and command gates.', tools: [
      ...tools.filter(t => !['memory_read', 'memory_write'].includes(t.name)).map(t => ({ type: 'function', name: t.name, description: t.description || t.name, inputSchema: t.input_schema ?? t.inputSchema ?? { type: 'object' } })), ...MEMORY_TOOLS,
    ] }]
  }
  async function memory(s, tool, args) {
    if (!s.memoryDir || !isAbsolute(s.memoryDir)) throw new RpcError('shared memory is not available for this conversation', 'not_running')
    if (typeof args?.path !== 'string' || !args.path || isAbsolute(args.path)) throw new RpcError('memory path must be relative', 'invalid_input')
    const target = resolve(s.memoryDir, args.path)
    if (!target.startsWith(resolve(s.memoryDir) + sep)) throw new RpcError('memory path is outside shared memory', 'invalid_input')
    if (tool === 'memory_write' && s.mode === 'plan') throw new RpcError('plan mode cannot write shared memory', 'read_only')
    if (tool === 'memory_write' && typeof args.content !== 'string') throw new RpcError('memory content must be text', 'invalid_input')
    let base
    try { base = await realpath(s.memoryDir) } catch (e) {
      if (e.code !== 'ENOENT' || tool === 'memory_write' && s.mode === 'plan') throw e
      if (tool === 'memory_read') return ''
      await mkdir(s.memoryDir, { recursive: true, mode: 0o700 }); base = await realpath(s.memoryDir)
    }
    let checked
    try { checked = await realpath(target) } catch (e) {
      if (e.code !== 'ENOENT') throw e
      if (tool === 'memory_read') return ''
      // A new note may use only an existing parent directory, preventing symlink traversal while making directories.
      checked = join(await realpath(dirname(target)), target.slice(dirname(target).length + 1))
    }
    if (!checked.startsWith(base + sep)) throw new RpcError('memory path resolves outside shared memory', 'invalid_input')
    if (tool === 'memory_read') return readFile(checked, 'utf8')
    await writeFile(checked, args.content, { mode: 0o600 }); return 'Memory note saved.'
  }
  async function invoke(s, name, args, signal) {
    let result
    if (['memory_read', 'memory_write'].includes(name)) result = { content: [{ type: 'text', text: await memory(s, name, args) }] }
    else {
      if (!s.toolNames.has(name)) throw new RpcError('Persona tool is not available', 'unsupported')
      result = await rt.callTool({ name, args, session_id: s.id, assistant: true }, { signal })
    }
    return result
  }
  async function tool(s, params, signal) {
    if (params.threadId !== s.native || params.namespace !== 'persona') throw new RpcError('tool call belongs to another conversation', 'not_found')
    const args = typeof params.arguments === 'string' ? JSON.parse(params.arguments) : params.arguments
    const result = await invoke(s, params.tool, args, signal)
    const contentItems = (result.content ?? []).flatMap(c => c.type === 'text' ? [{ type: 'inputText', text: c.text }]
      : c.type === 'image' ? [{ type: 'inputImage', imageUrl: `data:${c.mimeType ?? c.mime_type ?? 'image/png'};base64,${c.data}` }] : [])
    return { success: result.is_error !== true && result.isError !== true, contentItems }
  }
  async function worker(s) {
    if (s.worker) return s.worker
    const permissions = assistantPolicy(s.mode, s.memoryDir)
    const route = await mcp.allocate(s)
    const local = { ...profile, cwd: s.cwd, env: { ...profile.env, ...(s.env ?? {}) }, external_queue: undefined, owner_dir: undefined,
      start: { ...profile.start, approvalPolicy: permissions.approvalPolicy, sandbox: permissions.sandboxPolicy.type === 'readOnly' ? 'read-only' : permissions.sandboxPolicy.type === 'dangerFullAccess' ? 'danger-full-access' : 'workspace-write' } }
    local.env.PERSONA_BRIDGE_MCP_TOKEN = route.token
    // Persona owns confirmation and command gates; native MCP approval must not reject these routed calls.
    local.args = ['-c', `mcp_servers.persona.url=${JSON.stringify(route.url)}`, '-c', 'mcp_servers.persona.bearer_token_env_var="PERSONA_BRIDGE_MCP_TOKEN"', '-c', 'mcp_servers.persona.default_tools_approval_mode="auto"', ...profile.args]
    s.route = route
    let provider
    const owns = () => provider && s.worker === provider
    const hooks = {
      process: pid => { if (owns()) { s.pid = pid; rt.assistantPid(s.id, pid) } },
      delta: (id, item, delta) => { if (owns() && id === s.native) { s.stream += delta; rt.stream(s.id, s.stream) } },
      streamEnd: id => { if (owns() && id === s.native) { s.busy = false; s.stream = ''; rt.streamEnd(s.id); void sync(s).catch(() => {}); rt.sessionsChanged(0) } },
      completed: (id, turn) => { if (owns() && id === s.native && turn.status === 'failed') { s.failed = true; s.items.push({ id: `${turn.id}:error`, seq: (s.items.at(-1)?.seq ?? 0) + 1, role: 'system', kind: 'notice', text: turn.error?.message || 'Assistant execution failed', ts: clock() }); rt.sessionsChanged(0) } },
      changed: id => { if (owns() && id === s.native) void sync(s).catch(() => {}) },
      ask: (card, signal) => { if (!owns()) throw new RpcError('assistant worker was replaced', 'not_running'); return rt.ask({ ...card, session_id: s.id }, { signal }) },
      mcpApproval: p => owns() && p.threadId === s.native && p.serverName === 'persona' && (s.toolNames.has(p._meta?.tool_name) || ['memory_read', 'memory_write'].includes(p._meta?.tool_name)),
      tool: (params, signal) => { if (!owns()) throw new RpcError('assistant worker was replaced', 'not_running'); return tool(s, params, signal) },
      disconnected: () => { route.release(); if (!owns()) return; rt.assistantPid(s.id, 0); s.pid = 0; s.worker = null; s.failed = s.busy; s.busy = false; rt.sessionsChanged(0) },
    }
    provider = (options.providerFactory ?? appServer)(local, hooks, options.connectProvider ? { connect: options.connectProvider } : {})
    s.worker = provider
    try { if (s.native) { await inventory(s); await provider.resume(s.native) } }
    catch (e) {
      retire(s)
      if (supervision && s.supervisionInstructions) throw new RpcError('native supervision instructions could not be applied; no message was sent', 'assistant_supervision_runtime')
      throw e
    }
    return provider
  }
  async function workerWithPolicy(s, params) {
    const next = policy(params, supervision ? s.supervisionInstructions : ''), previous = s.supervisionInstructions
    if (s.busy && next !== previous) throw new RpcError('finish the current turn before changing supervision instructions', 'busy')
    s.supervisionInstructions = next
    try { const provider = await worker(s); await save(); return provider }
    catch (error) { s.supervisionInstructions = previous; await save(); throw error }
  }
  async function sync(s) {
    if (!s.native) return s
    let result
    try { result = await (s.worker ?? historyReader).read(s.native) }
    catch (error) {
      if (s.busy && error.code === 'provider_error' && /is empty|thread not loaded/.test(error.message)) return s
      throw error
    }
    const changed = fingerprint(result.items) !== fingerprint(s.items)
    const prefix = s.items.every((item, i) => fingerprint(item) === fingerprint(result.items[i]))
    const appendOnly = prefix && (result.items.at(-1)?.seq ?? 0) > (s.items.at(-1)?.seq ?? 0)
    const from = appendOnly ? s.items.at(-1)?.seq ?? 0 : 0
    const offset = appendOnly ? s.items.length : 0
    if (changed && !appendOnly) s.history = `${runtimeId}:${fingerprint(result.items)}`
    s.items = result.items; s.title = result.meta.title || s.title; s.updated = result.meta.updated_at || s.updated
    if (result.meta.model) s.model = result.meta.model
    if (!s.busy) s.failed = result.meta.status === 'offline'
    if (changed) rt.append(s.id, { items: s.items.slice(offset).map(light), fromSeq: from, toSeq: s.items.at(-1)?.seq ?? 0, history: s.history })
    return s
  }
  async function send(params) {
    const s = get(params.session_id)
    if (params.assistant !== true) throw new RpcError('this launcher serves Persona assistant conversations', 'unsupported')
    const mode = params.mode || s.mode
    const requestedPolicy = policy(params, supervision ? s.supervisionInstructions : '')
    assistantPolicy(mode, params.memory_dir || s.memoryDir)
    if (s.busy && mode !== s.mode) throw new RpcError('finish the current turn before changing permissions', 'busy')
    if (s.busy && params.model && !sameModel(catalog, params.model, s.model)) throw new RpcError('finish the current turn before changing models', 'busy')
    if (s.busy && requestedPolicy !== s.supervisionInstructions) throw new RpcError('finish the current turn before changing supervision instructions', 'busy')
    if (params.env) s.env = { ...params.env }
    s.mode = mode; s.memoryDir = params.memory_dir || s.memoryDir
    const operation = async () => {
      const previousPolicy = s.supervisionInstructions
      const provider = await workerWithPolicy(s, params)
      if (s.pid) rt.assistantPid(s.id, s.pid)
      const selectedModel = params.model ? nativeModel(catalog, params.model) : ''
      const native_options = { ...assistantPolicy(s.mode, s.memoryDir), ...(selectedModel ? { model: selectedModel } : {}), ...(params.effort ? { effort: params.effort } : {}) }
      if (params.context) native_options.additionalContext = { persona: { kind: 'application', value: params.context } }
      if (supervision || previousPolicy) native_options.additionalContext = { ...native_options.additionalContext,
        persona_supervision: { kind: 'application', value: s.supervisionInstructions || CLEARED_SUPERVISION } }
      s.failed = false; s.busy = true; s.stream = ''; s.updated = clock(); rt.sessionsChanged(0)
      try { await provider.send(s.native, { text: params.text, images: params.images, client_msg_id: params.client_msg_id, native_options }) }
      catch (e) {
        s.busy = false; s.failed = true
        if (e.data?.delivered !== 'unknown') { s.supervisionInstructions = previousPolicy; await save() }
        rt.sessionsChanged(0)
        if (supervision && e.data?.provider_code === -32602) throw new RpcError('native supervision instructions were refused; no message was sent', 'assistant_supervision_runtime')
        throw e
      }
      if (selectedModel) s.model = selectedModel
      if (params.effort) s.effort = params.effort
      await save(); return {}
    }
    const job = s.chain.then(async () => {
      const result = params.client_msg_id ? await ledger.run(`send:${s.receiptId || s.id}:${params.client_msg_id}`, { text: params.text, images: params.images }, operation) : await operation()
      // A confirmed message stays deduplicated, while its separately acknowledged role metadata can still change.
      if (policy(params, supervision ? s.supervisionInstructions : '') !== s.supervisionInstructions) await workerWithPolicy(s, params)
      return result
    })
    s.chain = job.catch(() => {}); return job
  }
  const driver = {
    async listSessions() { return [...sessions.values()].map(row) },
    ...(typeof historyReader.models === 'function' ? { async models(params = {}) {
      if (params.launcher && params.launcher !== runtimeId) throw new RpcError('launcher belongs to another provider', 'launcher_missing')
      catalog = await historyReader.models({ refresh: params.refresh === true, model: setting.model || undefined })
      launcher.models = catalog; launcher.model = catalog.find(m => m.default)?.id || setting.model || ''
      rt.launchersChanged([launcher])
      return { agent: runtimeId, models: catalog }
    } } : {}),
    async start(params) {
      if (params.assistant !== true || !isAbsolute(params.cwd ?? '')) throw new RpcError('assistant start requires its Persona directory', 'invalid_input')
      const mode = params.permission_mode || 'default'; assistantPolicy(mode)
      const s = state({ id: `${prefix}${randomUUID()}`, native: null, cwd: resolve(params.cwd), mode,
        model: params.model || setting.model || launcher.model || '', effort: params.effort || '', created: clock(), updated: clock(), title: name, memoryDir: '', supervisionInstructions: policy(params) })
      s.env = params.env ? { ...params.env } : null; sessions.set(s.id, s); await save(); await rt.pushNow()
      try {
        await inventory(s); const provider = await worker(s)
        const selectedModel = nativeModel(catalog, s.model)
        const meta = await provider.create({ cwd: s.cwd, model: selectedModel || undefined })
        s.native = meta.id; s.model = meta.model || selectedModel; s.updated = clock(); await save(); rt.sessionsChanged(0)
        return { session: row(s) }
      } catch (e) { s.failed = true; s.worker?.stop(); s.worker = null; await save(); rt.sessionsChanged(0); throw e }
    },
    send,
    async items(params) { const s = get(params.session_id); await sync(s); return page(s.items.map(light), params, { history: s.history, toSeq: s.items.at(-1)?.seq ?? 0 }) },
    async item(params) { const s = get(params.session_id); await sync(s); const item = s.items.find(i => i.id === params.item_id); if (!item) throw new RpcError('message not found', 'not_found'); return item },
    async cursor(id) { const s = get(id); await sync(s); return { history: s.history, to_seq: s.items.at(-1)?.seq ?? 0 } },
    async interrupt(params) { const s = get(params.session_id); if (!s.worker || !s.busy) return { settled: true }; return s.worker.interrupt(s.native) },
    async close(params) {
      const s = get(params.session_id)
      if (s.busy) await driver.interrupt(params)
      retire(s); s.supervisionInstructions = ''
      await save(); rt.sessionsChanged(0)
    },
    async modes(params) {
      const s = get(params.session_id), mode = params.permission_mode || s.mode
      assistantPolicy(mode, s.memoryDir)
      if (s.busy && (mode !== s.mode || params.model && !sameModel(catalog, params.model, s.model) || params.effort && params.effort !== s.effort)) throw new RpcError('conversation is busy', 'busy')
      if (params.env) s.env = { ...params.env }
      const provider = await worker(s)
      const selectedModel = params.model ? nativeModel(catalog, params.model) : ''
      await provider.modes(s.native, { ...assistantPolicy(mode, s.memoryDir), ...(selectedModel ? { model: selectedModel } : {}), ...(params.effort ? { effort: params.effort } : {}) })
      s.mode = mode; if (selectedModel) s.model = selectedModel; if (params.effort) s.effort = params.effort
      await save(); rt.sessionsChanged(0)
    },
    hasLocalClient() { return false },
  }
  rt = createRuntime(driver, { runtime: runtimeId, name, version: '0.3.0', launcher: runtimeId, launchers: [launcher], assistant: true, assistantEnvironment: true, supervisionPolicy: supervision,
    modelSwitch: true, readonly: true, answerFirst: 'phone', ...options.runtimeOptions })
  return { runtime: rt, driver, sessions, mcpStats: mcp.stats,
    async start() {
      stopped = false; await ledger.load()
      try {
        const records = JSON.parse(await readFile(metadataPath, 'utf8'))
        for (const record of records) {
          const id = migratedId(record.id)
          if (id?.startsWith(prefix) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id) && isAbsolute(record.cwd ?? ''))
            sessions.set(id, state({ ...record, id, receiptId: record.receiptId || record.id }))
        }
        await save()
      } catch (e) { if (e.code !== 'ENOENT') throw e }
      if (driver.models) await driver.models().catch(() => {})
      await rt.start(); timer = setInterval(() => { if (!stopped) for (const s of sessions.values()) if (s.worker && (s.busy || rt.watching(s.id))) void sync(s).catch(() => {}) }, 1000); timer.unref?.()
    },
    async stop() { stopped = true; clearInterval(timer); for (const s of sessions.values()) { rt.assistantPid(s.id, 0); s.worker?.stop() } mcp.stop(); historyReader.stop(); rt.stop(); await saving },
  }
}
