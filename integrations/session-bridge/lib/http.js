import { at, expand, secret, scalar } from './config.js'
import { normalizeSession, messageItems } from './map.js'
import { RpcError } from '../../runtime-sdk/index.js'

export function httpSessions(profile, hooks = {}, options = {}) {
  const fetcher = options.fetch ?? fetch
  const abort = new AbortController()
  const sessionCache = new Map()
  async function request(route, data = {}) {
    const path = expand(route.path, data)
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('provider route must be an absolute path on its configured origin')
    const url = new URL(path, profile.base_url)
    if (url.origin !== new URL(profile.base_url).origin) throw new Error('provider route changes origin')
    const query = expand(route.query ?? {}, data)
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, scalar(v))
    const headers = { Accept: 'application/json', ...profile.headers }
    if (profile.auth) headers[profile.auth.header ?? 'Authorization'] = (profile.auth.prefix ?? 'Bearer ') + await secret(profile.auth, options.env)
    const method = route.method ?? 'GET', body = expand(route.body, data)
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    try {
      response = await fetcher(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(profile.timeout_ms ?? 30_000)]) })
    } catch {
      throw new RpcError(`provider ${method} request was not acknowledged`, method === 'GET' ? 'not_running' : 'delivery_unknown', method === 'GET' ? {} : { delivered: 'unknown' })
    }
    if (!response.ok) throw new RpcError(`provider returned HTTP ${response.status}`, response.status === 401 || response.status === 403 ? 'unauthorized' : response.status === 404 ? 'not_found' : 'provider_error')
    let result
    try { result = await response.json() } catch { throw new Error('provider did not return JSON') }
    if (route.error_field && at(result, route.error_field)) throw new RpcError('provider rejected request', 'provider_error')
    return result
  }
  async function context() {
    const values = {}
    for (const route of profile.context ? (Array.isArray(profile.context) ? profile.context : [profile.context]) : []) {
      const result = at(await request(route, { context: values }), route.result)
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('provider account context is not an object')
      Object.assign(values, result)
    }
    for (const [name, ref] of Object.entries(profile.context_values ?? {})) {
      const value = await secret(ref, options.env)
      if (ref.as === 'integer') {
        if (!/^-?\d+$/.test(value) || typeof JSON.rawJSON !== 'function') throw new Error('integer context fields require an exact integer string and JSON.rawJSON support')
        const number = BigInt(value)
        if (number < -(1n << 63n) || number >= (1n << 63n)) throw new Error('integer context field exceeds int64')
        values[name] = JSON.rawJSON(number.toString())
      } else values[name] = value
    }
    return { context: values }
  }
  async function list() {
    const route = profile.routes.list, result = [], seen = new Set()
    const ctx = await context()
    let cursor, pageNumber = route.first_page ?? 1
    for (let page = 0; page < (profile.max_pages ?? 1000); page++) {
      const response = await request(route, { ...ctx, cursor, page: pageNumber, limit: route.limit ?? 100 })
      const rows = at(response, route.result)
      if (!Array.isArray(rows)) throw new Error('provider session list is not an array')
      for (const raw of rows) { const s = normalizeSession(raw, profile.session); sessionCache.set(s.id, s); result.push(s) }
      const more = route.has_more_field && at(response, route.has_more_field)
      const next = (route.cursor_field && at(response, route.cursor_field)) || (more && route.cursor_from_last && at(rows.at(-1), route.cursor_from_last))
      if (next && more !== false) {
        if (seen.has(next)) throw new Error('provider repeated a history cursor')
        seen.add(next); cursor = next
      } else if (route.page_parameter && rows.length === (route.limit ?? 100)) pageNumber++
      else return result
    }
    throw new Error('provider history exceeds max_pages')
  }
  return {
    list,
    async read(id) {
      const route = profile.routes.read
      const ctx = await context()
      const response = route.meta_from_list ? undefined : await request(route, { ...ctx, id })
      if (route.meta_from_list && !sessionCache.has(id)) await list()
      const meta = route.meta_from_list ? sessionCache.get(id) : normalizeSession(at(response, route.session_result), profile.session)
      if (!meta) throw new RpcError('conversation was not found in the provider list', 'not_found')
      if (meta.id !== String(id)) throw new Error('provider returned a different conversation')
      let messages = at(response, route.messages_result)
      if (route.messages || route.meta_from_list) {
        const mr = route.messages ?? route, seen = new Set()
        messages = []
        let cursor, complete = false
        for (let i = 0; i < (profile.max_pages ?? 1000); i++) {
          const result = await request(mr, { ...ctx, id, cursor, limit: mr.limit ?? 100 })
          const batch = at(result, mr.result)
          if (!Array.isArray(batch)) throw new Error('provider message page is not an array')
          messages.push(...batch)
          const next = mr.cursor_field && at(result, mr.cursor_field)
          if (!next || (mr.has_more_field && at(result, mr.has_more_field) === false)) { complete = true; break }
          if (seen.has(next)) throw new Error('provider repeated a message cursor')
          cursor = next; seen.add(next)
        }
        if (!complete) throw new Error('provider message history exceeds max_pages')
        if (mr.order === 'desc') messages.reverse()
      }
      if (!Array.isArray(messages)) throw new Error('provider messages are not an array')
      if (route.verify_message_field && messages.some(m => String(at(m, route.verify_message_field)) !== id)) throw new Error('provider returned messages from a different conversation')
      return { meta, items: messageItems(messages, profile.message) }
    },
    ...(profile.routes.create ? { async create(params) {
      const route = profile.routes.create
      const response = await request(route, { ...await context(), text: params.prompt, cwd: params.cwd, model: params.model, client_msg_id: params.client_msg_id })
      const meta = normalizeSession(at(response, route.result), route.session ?? profile.session)
      sessionCache.set(meta.id, meta)
      return { ...meta, first_message_sent: route.first_message_sent === true }
    } } : {}),
    ...(profile.routes.send ? { async send(id, params) {
      if (params.images?.length) throw new RpcError('this provider does not support image attachments through the bridge', 'unsupported')
      if (!params.text?.trim()) throw new RpcError('enter a message', 'invalid_input')
      const response = await request(profile.routes.send, { ...await context(), id, text: params.text, client_msg_id: params.client_msg_id })
      hooks.changed?.(id)
      return profile.routes.send.queued_field && at(response, profile.routes.send.queued_field) ? { queued: true } : {}
    } } : {}),
    ...(profile.routes.interrupt ? { async interrupt(id) { await request(profile.routes.interrupt, { ...await context(), id }); hooks.changed?.(id); return {} } } : {}),
    ...(profile.routes.rename ? { async rename(id, title) { await request(profile.routes.rename, { ...await context(), id, title }); hooks.changed?.(id) } } : {}),
    stop() { abort.abort() },
  }
}
