import { stdio } from './rpc.js'
import { spawn } from 'node:child_process'
import { expand } from './config.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeSession, threadItems } from './map.js'
import { RpcError } from '../../runtime-sdk/index.js'
import { nativeModelCatalog } from './models.js'

export function appServer(profile, hooks = {}, options = {}) {
  let rpc, pendingPeer, connecting, closed = false
  const approvals = new Map()
  const loaded = new Set()
  const fresh = new Set()
  const turns = new Map()
  async function hasExternalOwner(id) {
    if (options.ownerAlive) return options.ownerAlive(id)
    if (!profile.owner_dir || !/^[a-f0-9-]{36}$/i.test(id)) return false
    try {
      const owner = JSON.parse(await readFile(join(profile.owner_dir, `${id}.owner.json`), 'utf8'))
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false
      process.kill(owner.pid, 0)
      return true
    } catch { return false }
  }
  async function queueExternal(id, params, cwd) {
    if (params.images?.length) throw new RpcError('the external queue accepts text messages', 'unsupported')
    if (!params.text?.trim()) throw new RpcError('enter a message', 'invalid_input')
    if (options.queue) return options.queue(id, params)
    const queue = profile.external_queue
    const args = queue.args.map(arg => expand(arg, { id, text: params.text }))
    await new Promise((resolve, reject) => {
      const child = spawn(queue.command, args, { cwd: cwd || profile.cwd, env: { ...process.env, ...profile.env }, stdio: 'ignore', shell: false })
      const timer = setTimeout(() => { child.kill(); reject(new RpcError('external queue did not acknowledge delivery', 'delivery_unknown', { delivered: 'unknown' })) }, queue.timeout_ms ?? 30_000)
      child.once('error', () => { clearTimeout(timer); reject(new RpcError('external queue command is unavailable', 'not_running')) })
      child.once('exit', code => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new RpcError('external queue delivery was not confirmed', 'delivery_unknown', { delivered: 'unknown' }))
      })
    })
    return { queued: true }
  }
  async function connect() {
    if (closed) throw new RpcError('provider has stopped', 'not_running')
    if (rpc && !rpc.closed) return rpc
    if (connecting) return connecting
    connecting = (async () => {
      const peer = await (options.connect ?? stdio)(profile)
      if (closed) { peer.close(); throw new RpcError('provider has stopped', 'not_running') }
      pendingPeer = peer
      hooks.process?.(peer.pid ?? 0)
      peer.on('notification', ({ method, params }) => {
        const id = params?.threadId ?? params?.thread?.id
        if (method === 'serverRequest/resolved') approvals.get(params.requestId)?.abort()
        if (method === 'turn/started') turns.set(id, params.turn.id)
        if (method === 'turn/completed') { turns.delete(id); hooks.completed?.(id, params.turn); hooks.streamEnd?.(id) }
        if (method === 'item/agentMessage/delta') hooks.delta?.(id, params.itemId, params.delta)
        if (method === 'item/completed' || method === 'turn/completed' || method === 'thread/status/changed') hooks.changed?.(id)
      })
      peer.on('request', async request => {
        const p = request.params ?? {}, id = p.threadId
        if (!id || !hooks.ask) { peer.reject(request.id, 'answer this request in the provider'); return }
        const ctl = new AbortController(); approvals.set(request.id, ctl)
        try {
          const card = { id: `${profile.id}:${id}:${request.id}`, session_id: id }
          if (request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval') {
            const answer = await hooks.ask({ ...card, kind: 'permission', tool_name: request.method.includes('command') ? 'Bash' : 'Edit', tool_input: { command: p.command, cwd: p.cwd, reason: p.reason }, summary: p.reason || p.command || 'File change' }, ctl.signal)
            if (ctl.signal.aborted) return
            peer.reply(request.id, { decision: answer.allow === true ? 'accept' : 'decline' })
          } else if (request.method === 'mcpServer/elicitation/request' && p.mode === 'form' && p._meta?.codex_approval_kind === 'mcp_tool_call') {
            let allow
            if (hooks.mcpApproval) allow = await hooks.mcpApproval(p)
            else {
              const answer = await hooks.ask({ ...card, kind: 'permission', tool_name: p._meta.tool_name || p.serverName, tool_input: p._meta.tool_params || {}, summary: p.message }, ctl.signal)
              allow = answer.allow === true
            }
            if (ctl.signal.aborted) return
            peer.reply(request.id, { action: allow ? 'accept' : 'decline', ...(allow ? { content: {} } : {}) })
          } else if (request.method === 'item/tool/requestUserInput') {
            const answer = await hooks.ask({ ...card, kind: 'question', questions: (p.questions ?? []).map(q => ({ question: q.question, header: q.header, options: q.options, id: q.id })) }, ctl.signal)
            if (ctl.signal.aborted) return
            peer.reply(request.id, { answers: answer.answers ?? {} })
          } else if (request.method === 'item/tool/call' && hooks.tool) {
            const result = await hooks.tool(p, ctl.signal)
            if (!ctl.signal.aborted) peer.reply(request.id, result)
          } else peer.reject(request.id, 'unsupported provider interaction')
        } catch { if (!peer.closed && !ctl.signal.aborted) peer.reject(request.id, 'interaction cancelled') }
        finally { approvals.delete(request.id) }
      })
      peer.on('disconnect', () => { loaded.clear(); turns.clear(); for (const a of approvals.values()) a.abort(); approvals.clear(); hooks.process?.(0); hooks.disconnected?.() })
      try {
        await peer.call('initialize', { clientInfo: { name: 'persona-session-bridge', version: '0.1.0' }, capabilities: { experimentalApi: true } })
        if (closed) throw new RpcError('provider has stopped', 'not_running')
        peer.notify('initialized'); rpc = peer; return peer
      } catch (err) { peer.close(); throw err }
      finally { if (pendingPeer === peer) pendingPeer = undefined }
    })().finally(() => { connecting = undefined })
    return connecting
  }
  const row = t => normalizeSession(t, { updated_at: 'updatedAt', started_at: 'createdAt', title: 'name', status: 'status.type', statuses: { active: 'working', idle: 'done', systemError: 'offline', notLoaded: 'done' } })
  async function pages(method, params) {
    const peer = await connect(), out = [], cursors = new Set()
    let cursor
    for (let i = 0; i < (profile.max_pages ?? 1000); i++) {
      const result = await peer.call(method, { ...params, ...(cursor ? { cursor } : {}) })
      out.push(...result.data)
      if (!result.nextCursor) return out
      if (cursors.has(result.nextCursor)) throw new Error('provider repeated a history cursor')
      cursor = result.nextCursor; cursors.add(cursor)
    }
    throw new Error('provider history exceeds max_pages; increase it to read the remaining history')
  }
  async function read(id) {
    const peer = await connect()
    const result = await peer.call('thread/read', { threadId: id, includeTurns: true })
    const thread = result.thread
    if (profile.paged_history !== false) {
      thread.turns = await pages('thread/turns/list', { threadId: id, limit: 100, sortDirection: 'asc', itemsView: 'full' })
    }
    const active = thread.turns?.findLast(t => t.status === 'inProgress')
    if (active) turns.set(id, active.id); else turns.delete(id)
    const meta = row(thread)
    if (active) meta.status = 'working'
    else if (thread.turns?.at(-1)?.status === 'failed') meta.status = 'offline'
    return { meta, items: threadItems(thread) }
  }
  function input(params) {
    const blocks = []
    if (params.text) blocks.push({ type: 'text', text: params.text, text_elements: [] })
    for (const image of params.images ?? []) {
      if (!image.data) throw new RpcError('image data is missing', 'invalid_input')
      blocks.push({ type: 'image', url: `data:${image.mime ?? 'image/png'};base64,${image.data}` })
    }
    if (!blocks.length) throw new RpcError('enter a message', 'invalid_input')
    return blocks
  }
  return {
    async list() { return (await pages('thread/list', { limit: 100, archived: false })).filter(t => !t.ephemeral).map(row) },
    async models({ refresh = false, model } = {}) {
      const entries = await pages('model/list', { limit: 100, ...(refresh ? { forceRefresh: true } : {}) })
      let selected = model || profile.turn?.model || profile.start?.model
      let effort = profile.turn?.effort || profile.start?.effort
      try { const config = (await (await connect()).call('config/read', { includeLayers: false })).config; selected ||= config?.model; effort ||= config?.model_reasoning_effort }
      catch (error) { if (error.data?.provider_code !== -32601) throw error }
      return nativeModelCatalog(entries, selected, effort)
    },
    read,
    async send(id, params) {
      const peer = await connect()
      const snapshot = fresh.has(id) ? undefined : await read(id)
      if (profile.external_queue && !loaded.has(id) && (turns.has(id) || await hasExternalOwner(id))) {
        if (params.native_options?.sandboxPolicy?.type === 'readOnly') throw new RpcError('an external writer cannot acquire read-only sandbox controls', 'readonly_unsupported')
        const result = await queueExternal(id, params, snapshot?.meta.cwd)
        hooks.changed?.(id); return result
      }
      if (!loaded.has(id)) {
        const readonly = params.native_options?.sandboxPolicy?.type === 'readOnly'
        const resumed = await peer.call('thread/resume', { threadId: id, ...(readonly ? { sandbox: 'read-only', approvalPolicy: params.native_options.approvalPolicy } : {}) })
        if (readonly && resumed.sandbox?.type !== 'readOnly') throw new RpcError('native backend did not confirm read-only execution', 'readonly_unsupported')
        loaded.add(id)
      }
      const turnId = turns.get(id)
      const blocks = input(params)
      if (turnId) {
        await peer.call('turn/steer', { threadId: id, expectedTurnId: turnId, input: blocks, ...(params.native_options?.additionalContext ? { additionalContext: params.native_options.additionalContext } : {}) })
      } else {
        const result = await peer.call('turn/start', { ...(profile.turn ?? {}), ...(params.native_options ?? {}), threadId: id, input: blocks, ...(params.client_msg_id ? { userMessageId: params.client_msg_id } : {}) })
        if (result.turn?.id) turns.set(id, result.turn.id)
      }
      fresh.delete(id)
      // Never retry a failed steer as a new turn: it may have reached the original turn.
      hooks.changed?.(id)
    },
    async create(params) {
      const peer = await connect()
      const result = await peer.call('thread/start', { ...(profile.start ?? {}), ...(params.native_options ?? {}), ...(params.cwd ? { cwd: params.cwd } : {}), ...(params.model ? { model: params.model } : {}) })
      if ((params.native_options?.sandbox ?? profile.start?.sandbox) === 'read-only' && result.sandbox?.type !== 'readOnly')
        throw new RpcError('native backend did not confirm read-only execution', 'readonly_unsupported')
      loaded.add(result.thread.id)
      fresh.add(result.thread.id)
      return row(result.thread)
    },
    async interrupt(id) {
      const peer = await connect(); await read(id)
      const turnId = turns.get(id)
      if (!turnId) return { settled: true }
      await peer.call('turn/interrupt', { threadId: id, turnId })
      hooks.changed?.(id); return {}
    },
    async rename(id, title) { await (await connect()).call('thread/name/set', { threadId: id, name: title }); hooks.changed?.(id) },
    async modes(id, settings) { await (await connect()).call('thread/settings/update', { threadId: id, ...settings }) },
    async resume(id) { await (await connect()).call('thread/resume', { threadId: id }); loaded.add(id) },
    stop() { closed = true; for (const a of approvals.values()) a.abort(); pendingPeer?.close(); rpc?.close() },
  }
}
