import { join } from 'node:path'
import { createRuntime, light, page, RpcError } from '../../runtime-sdk/index.js'
import { appServer } from './app-server.js'
import { httpSessions } from './http.js'
import { browserSessions } from './browser.js'
import { fingerprint, bridgeSessionId } from './map.js'
import { Ledger } from './ledger.js'
import { nativeModel } from './models.js'
import { PermissionStore, permissionModes, permissionPolicy, startPermissions } from './permissions.js'

export function createSessionBridge(profile, options = {}) {
  const runtimeId = `session-bridge-${profile.id}`, sessions = new Map(), refreshing = new Map(), deltas = new Map()
  const ledger = new Ledger(join(options.stateDir, `${profile.id}-delivery.json`))
  const nativeId = key => {
    for (const id of sessions.keys()) if (keyOf(id) === key) return id
    // Accept old direct bridge callers; only valid IDs are published to the node.
    const prefix = `${profile.id}:`
    if (!key?.startsWith(prefix)) throw new RpcError('conversation belongs to another provider', 'not_found')
    return key.slice(prefix.length)
  }
  const keyOf = id => bridgeSessionId(profile.id, id)
  let rt, stopped = false, polling = false, timer, lastList = 0
  const hooks = {
    changed: id => { if (id && rt.watching(keyOf(id))) void sync(id).catch(report); rt.sessionsChanged(0) },
    delta: (id, itemId, delta) => {
      const key = keyOf(id), previous = deltas.get(key)
      const content = (previous?.itemId === itemId ? previous.text : '') + delta
      deltas.set(key, { itemId, text: content }); rt.stream(key, content)
    },
    streamEnd: id => { deltas.delete(keyOf(id)); rt.streamEnd(keyOf(id)) },
    ask: (card, signal) => rt.ask({ ...card, session_id: keyOf(card.session_id) }, { signal }),
    disconnected: () => { for (const key of deltas.keys()) rt.streamEnd(key); deltas.clear(); for (const s of sessions.values()) s.offline = true; rt.sessionsChanged(0) },
  }
  const provider = options.provider ?? ({ 'app-server': appServer, http: httpSessions, browser: browserSessions }[profile.type])(profile, hooks, options)
  const controls = profile.type === 'app-server' && typeof provider.modes === 'function'
  const permissions = controls ? new PermissionStore(join(options.stateDir, `${profile.id}-permissions.json`)) : null
  const launcher = { name: runtimeId, display_name: profile.name, agent: runtimeId, model: '', prompt_optional: profile.type !== 'browser' && !profile.routes?.create?.first_message_sent,
    ...(controls ? { permission_modes: permissionModes } : {}) }
  const report = err => options.log?.(`${profile.id}: ${err.code ?? 'provider unavailable'}`)
  function state(id) {
    if (!sessions.has(id)) sessions.set(id, { items: [], generation: 0, history: `${runtimeId}:${fingerprint(id)}`, loaded: false })
    return sessions.get(id)
  }
  async function sync(id, passive = false) {
    if (refreshing.has(id)) {
      const pending = refreshing.get(id)
      if (!passive && pending.passive) return pending.job.catch(() => {}).then(() => sync(id))
      return pending.job
    }
    const job = (async () => {
      const { meta, items } = await provider.read(id, { passive })
      if (String(meta.id) !== id) throw new Error('provider returned a different conversation')
      const s = state(id), oldLength = s.items.length, oldSeq = s.items.at(-1)?.seq ?? 0
      const samePrefix = s.items.every((item, i) => fingerprint(item) === fingerprint(items[i]))
      const changed = fingerprint(s.items) !== fingerprint(items)
      const appendOnly = samePrefix && (items.at(-1)?.seq ?? 0) > oldSeq
      if (s.loaded && changed && !appendOnly) { s.generation++; s.history = `${runtimeId}:${fingerprint(items)}:${s.generation}` }
      const from = appendOnly ? oldSeq : 0
      s.meta = meta; s.offline = false; s.items = items; s.loaded = true
      if (changed) {
        rt.append(keyOf(id), { items: items.slice(appendOnly ? oldLength : 0).map(light), fromSeq: from, toSeq: items.at(-1)?.seq ?? 0, history: s.history })
        rt.sessionsChanged(0)
      }
      return s
    })().finally(() => refreshing.delete(id))
    refreshing.set(id, { job, passive }); return job
  }
  function row(id, s) {
    const meta = s.meta
    return { session_id: keyOf(id), title: meta?.title || profile.name, cwd: meta?.cwd || profile.cwd || '',
      status: s.offline ? 'offline' : meta?.status ?? 'done', updated_at: meta?.updated_at ?? new Date(0).toISOString(), started_at: meta?.started_at,
      rev: Number.parseInt(fingerprint(s.items).slice(0, 12), 16), model: meta?.model,
      permission_mode: permissions?.get(id),
      space_id: profile.id, space_name: profile.name, last_text: s.items.findLast(item => item.role === 'assistant' && item.kind === 'text')?.text ?? '' }
  }
  async function refresh() {
    await permissions?.load()
    const rows = await provider.list(), seen = new Set()
    for (const meta of rows) {
      if (options.ignoreSession?.(String(meta.id))) continue
      const id = String(meta.id); seen.add(id)
      const s = state(id), status = profile.type === 'browser' && s.loaded && rt.watching(keyOf(id)) ? s.meta.status : meta.status
      s.meta = { ...s.meta, ...meta, status }; s.offline = false
    }
    for (const [id] of sessions) if (!seen.has(id) && !rt.watching(keyOf(id))) sessions.delete(id)
    lastList = Date.now(); rt.sessionsChanged(0)
  }
  async function poll() {
    if (polling || stopped) return
    polling = true
    try {
      if (Date.now() - lastList >= (profile.list_ms ?? 30_000)) await refresh().catch(report)
      // Each provider has a separate loop; a disconnected desktop cannot stall the other providers.
      for (const id of sessions.keys()) if (rt.watching(keyOf(id))) await sync(id, true).catch(report)
    } finally { polling = false }
  }
  async function send(id, params, deduplicate = true) {
    await permissions?.load()
    const s = await sync(id)
    if (s.meta.can_send === false) throw new RpcError('the provider marks this conversation as read-only; start a new one', 'read_only')
    const mode = permissions?.get(id)
    const operation = () => provider.send(id, { ...params, ...(mode ? { native_options: { ...params.native_options, ...permissionPolicy(mode) } } : {}) })
    const outcome = deduplicate && params.client_msg_id ? await ledger.run(`send:${id}:${params.client_msg_id}`, { text: params.text, images: params.images }, operation) : await operation()
    s.meta.status = 'working'; rt.sessionsChanged(0); return outcome
  }
  const driver = {
    async listSessions() { return [...sessions].map(([id, s]) => row(id, s)) },
    ...(typeof provider.models === 'function' ? { async models(params = {}) {
      if (params.launcher && params.launcher !== runtimeId) throw new RpcError('launcher belongs to another provider', 'launcher_missing')
      const models = await provider.models({ refresh: params.refresh === true })
      launcher.models = models; launcher.model = models.find(m => m.default)?.id || ''
      rt.launchersChanged([launcher])
      return { agent: runtimeId, models }
    } } : {}),
    async listHistory(params) { await refresh(); return rt.history([...sessions].map(([id, s]) => row(id, s)), params) },
    async items(params) {
      const s = await sync(nativeId(params.session_id))
      return page(s.items.map(light), params, { history: s.history, toSeq: s.items.at(-1)?.seq ?? 0 })
    },
    async item(params) {
      const s = await sync(nativeId(params.session_id)), item = s.items.find(i => i.id === params.item_id)
      if (!item) throw new RpcError('message was not found', 'not_found')
      return item
    },
    async cursor(key) {
      const id = nativeId(key), cached = sessions.get(id)
      const s = cached?.loaded ? await sync(id, true).catch(() => cached) : await sync(id)
      return { history: s.history, to_seq: s.items.at(-1)?.seq ?? 0 }
    },
    watchChanged(key, watching) { if (watching) void sync(nativeId(key)).catch(report); else { deltas.delete(key); rt.streamEnd(key) } },
    ...(provider.send ? { async send(params) { return send(nativeId(params.session_id), params) } } : {}),
    ...(provider.create ? { async start(params) {
      if (params.launcher && params.launcher !== runtimeId) throw new RpcError('launcher belongs to another provider', 'launcher_missing')
      if (profile.routes?.create?.first_message_sent && !params.prompt?.trim()) throw new RpcError('enter a first message', 'invalid_input')
      const mode = params.readonly === true ? 'plan' : params.permission_mode || undefined
      if (mode) {
        if (!controls) throw new RpcError('this backend cannot enforce the requested permission mode', 'readonly_unsupported')
        permissionPolicy(mode)
      }
      await permissions?.load()
      const create = async () => {
        const selectedModel = params.model ? nativeModel(launcher.models ?? [], params.model) : params.model
        const meta = await provider.create({ ...params, model: selectedModel, ...(mode ? { native_options: startPermissions(mode) } : {}) }), id = String(meta.id)
        const s = state(id); s.meta = meta
        try {
          if (mode) await permissions.set(id, mode)
          if (!meta.first_message_sent && (params.prompt || params.images?.length)) await provider.send(id, { text: params.prompt, images: params.images, client_msg_id: params.client_msg_id, ...(mode ? { native_options: permissionPolicy(mode) } : {}) })
        }
        catch (err) {
          const error = new RpcError('conversation was created but its first message was not confirmed', 'delivery_unknown', { delivered: 'unknown', session_id: keyOf(id), provider_error: err.code })
          error.cause = err; throw error
        }
        if (params.prompt || params.images?.length) s.meta.status = 'working'
        rt.sessionsChanged(0); return { id }
      }
      const result = params.client_msg_id ? await ledger.run(`start:${params.client_msg_id}`, { prompt: params.prompt, images: params.images, cwd: params.cwd, model: params.model, ...(mode ? { permission_mode: mode } : {}) }, create) : await create()
      if (!sessions.get(result.id)?.meta) await sync(result.id)
      return { session: { ...row(result.id, state(result.id)), started_by_persona: true } }
    } } : {}),
    ...(controls ? { async modes(params) {
      const id = nativeId(params.session_id); await permissions.load()
      const s = await sync(id)
      if (s.meta.status === 'working') throw new RpcError('finish the current turn before changing session settings', 'busy')
      const previous = permissions.get(id), mode = params.permission_mode || previous
      const settings = { ...(mode ? permissionPolicy(mode) : {}), ...(params.model ? { model: nativeModel(launcher.models ?? [], params.model) } : {}), ...(params.effort ? { effort: params.effort } : {}) }
      if (mode) await permissions.set(id, mode)
      try { await provider.modes(id, settings) }
      catch (error) { if (error.data?.delivered !== 'unknown') await permissions.set(id, previous); throw error }
      if (params.model) s.meta.model = settings.model
      rt.sessionsChanged(0); return {}
    } } : {}),
    ...(provider.interrupt ? { async interrupt(params) { return provider.interrupt(nativeId(params.session_id)) } } : {}),
    ...(provider.rename ? { async rename(params) { return provider.rename(nativeId(params.session_id), params.title) } } : {}),
  }
  rt = createRuntime(driver, { runtime: runtimeId, name: profile.name, version: '0.2.0', launcher: provider.create ? runtimeId : undefined, readonly: controls, modelSwitch: controls,
    launchers: provider.create ? [launcher] : [],
    answerFirst: 'phone', ...options.runtimeOptions })
  return { runtime: rt, driver, provider, sessions, refresh, sync,
    async start() { stopped = false; await ledger.load(); await refresh().catch(report); if (driver.models) await driver.models().catch(report); await rt.start(); timer = setInterval(() => void poll(), profile.poll_ms ?? 3000); timer.unref?.() },
    async stop() { stopped = true; clearInterval(timer); provider.stop?.(); rt.stop() },
  }
}
