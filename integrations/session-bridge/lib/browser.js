import { websocket } from './rpc.js'
import { RpcError } from '../../runtime-sdk/index.js'

// Runs inside the configured desktop page. Selectors belong to a local provider profile.
export async function pageOperation(operation, args, selectors) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const visible = e => e && e.getClientRects().length > 0
  const first = key => [...document.querySelectorAll(selectors[key] ?? '.__persona_missing__')].find(visible)
  const sessionRows = () => [...document.querySelectorAll(selectors.session)].map(e => ({
    id: e.getAttribute(selectors.session_id), title: (selectors.title ? e.querySelector(selectors.title) : e)?.innerText?.trim() || 'Conversation',
    active: e.getAttribute(selectors.active_attribute ?? 'data-conversation-active') === 'true',
  })).filter(s => s.id)
  const activeId = () => sessionRows().find(s => s.active)?.id ?? (selectors.url_id ? location.href.match(new RegExp(selectors.url_id))?.[1] : undefined)
  async function waitFor(test, message, ms = 15_000) {
    const end = Date.now() + ms
    while (Date.now() < end) { const value = test(); if (value) return value; await sleep(100) }
    throw new Error(message)
  }
  const readMessages = () => [...document.querySelectorAll(selectors.message)].filter(e => e.getAttribute(selectors.message_id)).map(e => ({
    id: e.getAttribute(selectors.message_id), role: e.matches(selectors.user) || e.closest(selectors.user) || e.querySelector(selectors.user) ? 'user' : 'assistant',
    text: (selectors.text ? e.querySelector(selectors.text) : e)?.innerText ?? '',
  }))
  async function collect(key, read) {
    const scroller = first(key)
    const rows = new Map(), order = []
    const capture = () => { for (const row of read()) { if (!rows.has(row.id)) order.push(row.id); rows.set(row.id, row) } }
    if (!scroller) { capture(); return order.map(id => rows.get(id)) }
    const saved = scroller.scrollTop
    try {
      scroller.scrollTop = 0; scroller.dispatchEvent(new Event('scroll')); await sleep(200)
      let repeats = 0, previous = '', end = Date.now() + 30_000
      while (Date.now() < end) {
        capture()
        const stamp = `${scroller.scrollTop}:${scroller.scrollHeight}:${rows.size}`
        repeats = stamp === previous ? repeats + 1 : 0; previous = stamp
        if (repeats >= 3) return order.map(id => rows.get(id))
        scroller.scrollTop += Math.max(100, scroller.clientHeight * 0.8); scroller.dispatchEvent(new Event('scroll')); await sleep(200)
      }
      throw new Error('desktop history did not finish loading')
    } finally { scroller.scrollTop = saved; scroller.dispatchEvent(new Event('scroll')) }
  }
  async function select(id) {
    if (activeId() === id) return
    const draft = first('input')
    if (draft && (draft.value || draft.innerText)?.trim()) throw new Error('finish or save the desktop draft before switching conversations')
    await collect('session_scroll', sessionRows)
    const e = [...document.querySelectorAll(selectors.session)].find(e => e.getAttribute(selectors.session_id) === id)
    if (!e) throw new Error('conversation is not available in the desktop list')
    e.click(); await waitFor(() => activeId() === id, 'desktop did not open the requested conversation')
    await waitFor(() => first('input') || first('message'), 'desktop conversation did not load')
    await sleep(200)
  }
  async function submit(text) {
    const input = first('input')
    if (!input) throw new Error('desktop message input is unavailable')
    if ((input.value || input.innerText)?.trim()) throw new Error('desktop has an unsent draft')
    input.focus()
    if ('value' in input) {
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      if (!document.execCommand('insertText', false, text)) throw new Error('desktop rich-text editor did not accept input')
    }
    await sleep(100)
    const send = await waitFor(() => { const button = first('send'); return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button }, 'desktop did not enable sending')
    const before = new Set(readMessages().map(m => m.id))
    send.click()
    try {
      const comparable = value => value.trim().replace(/\s+/g, ' ')
      await waitFor(() => readMessages().find(m => m.role === 'user' && !before.has(m.id) && comparable(m.text) === comparable(text)), 'desktop did not acknowledge the message')
    } catch { return { delivery_unknown: true } }
    return {}
  }
  if (operation === 'list') return collect('session_scroll', sessionRows)
  if (operation === 'read' || operation === 'read-current') {
    if (operation === 'read-current' && activeId() !== args.id) throw new Error('desktop is showing another conversation')
    await select(args.id)
    await waitFor(() => first('message') || first('empty'), 'desktop message history did not become available')
    const messages = operation === 'read-current' ? readMessages() : await collect('message_scroll', readMessages)
    return { id: activeId(), messages, working: !!first('stop'), title: sessionRows().find(s => s.id === args.id)?.title }
  }
  if (operation === 'send') { await select(args.id); return submit(args.text) }
  if (operation === 'create') {
    if (!args.text?.trim()) throw new Error('a desktop conversation needs a first message')
    const draft = first('input')
    if (draft && (draft.value || draft.innerText)?.trim()) throw new Error('desktop has an unsent draft')
    const old = args.previous_id ?? activeId(), oldPath = location.pathname
    if (!args.navigated) {
      const button = first('new')
      if (!button) throw new Error('desktop new conversation button is unavailable')
      button.click()
      await waitFor(() => (!activeId() || activeId() !== old) && (location.pathname !== oldPath || !activeId()), 'desktop did not switch to a new conversation')
    }
    await waitFor(() => first('input') && (!selectors.new_path || new RegExp(selectors.new_path).test(location.pathname)), 'desktop new conversation did not open')
    if (activeId() && activeId() === old) throw new Error('desktop still has the previous conversation selected')
    const result = await submit(args.text)
    if (result.delivery_unknown) return result
    const id = await waitFor(() => activeId() && activeId() !== old && activeId(), 'desktop did not provide the new conversation id')
    return { id, title: sessionRows().find(s => s.id === id)?.title || args.text.slice(0, 60) }
  }
  if (operation === 'interrupt') {
    await select(args.id); const button = first('stop')
    if (!button) return { settled: true }
    button.click(); await waitFor(() => !first('stop'), 'desktop did not stop the reply'); return { settled: true }
  }
  throw new Error('unsupported desktop operation')
}

export function browserSessions(profile, hooks = {}, options = {}) {
  let rpc, connecting, chain = Promise.resolve(), stopped = false
  const histories = new Map()
  async function connect() {
    if (stopped) throw new Error('desktop bridge stopped')
    if (rpc && !rpc.closed) return rpc
    if (connecting) return connecting
    connecting = (async () => {
      const response = await (options.fetch ?? fetch)(new URL('/json/list', profile.endpoint), { redirect: 'error', signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('desktop debugging endpoint is unavailable')
      const targets = (await response.json()).filter(t => t.type === 'page' && t.url?.startsWith(profile.target_url))
      if (targets.length !== 1) throw new Error('desktop profile must match exactly one conversation page')
      const endpoint = new URL(targets[0].webSocketDebuggerUrl)
      if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('desktop websocket must stay on loopback')
      rpc = await (options.connect ?? websocket)(endpoint.href)
      if (profile.keep_awake !== false) {
        await rpc.call('Page.setWebLifecycleState', { state: 'active' }).catch(() => {})
        await rpc.call('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
      }
      return rpc
    })().finally(() => { connecting = undefined })
    return connecting
  }
  function run(operation, args = {}) {
    const job = chain.then(async () => {
      const peer = await connect()
      if (operation === 'create' && profile.new_url) {
        const current = await peer.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true })
        args.previous_id = new URL(current.result.value).pathname.split('/').filter(Boolean).at(-1)
        await peer.call('Page.navigate', { url: profile.new_url })
        // The provider must expose its empty conversation route before any prompt is typed.
        await peer.call('Runtime.evaluate', { expression: `new Promise((resolve,reject)=>{const end=Date.now()+15000;function check(){if(document.readyState==='complete'&&document.querySelector(${JSON.stringify(profile.selectors.input)}))resolve(true);else if(Date.now()>end)reject(new Error('desktop route did not load'));else setTimeout(check,100)}check()})`, awaitPromise: true, returnByValue: true })
        args.navigated = true
      }
      const expression = `(${pageOperation.toString()})(${JSON.stringify(operation)},${JSON.stringify(args)},${JSON.stringify(profile.selectors)})`
      const result = await peer.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (result.exceptionDetails) throw new RpcError('desktop operation failed; check the desktop page and provider selectors', ['send', 'create'].includes(operation) ? 'delivery_unknown' : 'provider_error', ['send', 'create'].includes(operation) ? { delivered: 'unknown' } : {})
      const value = result.result?.value
      if (value?.delivery_unknown) throw new RpcError('desktop message acknowledgement was lost', 'delivery_unknown', { delivered: 'unknown' })
      return value
    })
    chain = job.catch(() => {}); return job
  }
  return {
    async list() { return (await run('list')).map(s => ({ ...s, status: 'done', can_send: true, updated_at: new Date(0).toISOString() })) },
    async read(id, { passive = false } = {}) {
      const result = await run(passive ? 'read-current' : 'read', { id })
      if (result.id !== id) throw new Error('desktop opened a different conversation')
      let messages = result.messages
      if (passive && histories.has(id)) {
        const previous = histories.get(id), updates = new Map(messages.map(m => [m.id, m]))
        const last = messages.findIndex(m => m.id === previous.at(-1)?.id), known = new Set(previous.map(m => m.id))
        messages = previous.map(m => updates.get(m.id) ?? m)
        if (last >= 0) messages.push(...result.messages.slice(last + 1).filter(m => !known.has(m.id)))
      }
      histories.set(id, messages)
      return { meta: { id, title: result.title, status: result.working ? 'working' : 'done', updated_at: new Date().toISOString(), can_send: true },
        items: messages.map((m, i) => ({ ...m, kind: 'text', seq: i + 1, ts: new Date(0).toISOString() })) }
    },
    async send(id, params) {
      if (params.images?.length) throw new RpcError('desktop bridge accepts text messages', 'unsupported')
      if (!params.text?.trim()) throw new RpcError('enter a message', 'invalid_input')
      await run('send', { id, text: params.text }); hooks.changed?.(id)
    },
    async create(params) {
      if (params.images?.length) throw new RpcError('desktop bridge accepts text messages', 'unsupported')
      const result = await run('create', { text: params.prompt })
      return { ...result, status: 'working', updated_at: new Date().toISOString(), can_send: true, first_message_sent: true }
    },
    ...(profile.selectors.stop ? { async interrupt(id) { return run('interrupt', { id }) } } : {}),
    stop() {
      stopped = true
      if (rpc && !rpc.closed && profile.keep_awake !== false) void rpc.call('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {}).finally(() => rpc.close())
      else rpc?.close()
    },
  }
}
