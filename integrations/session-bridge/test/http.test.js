import test from 'node:test'
import assert from 'node:assert/strict'
import { httpSessions } from '../lib/http.js'
import { expand } from '../lib/config.js'

const profile = { id: 'api', base_url: 'https://provider.example', auth: { env: 'PROVIDER_TOKEN' },
  routes: { list: { path: '/sessions', query: { cursor: '{cursor}' }, result: 'sessions', cursor_field: 'next' },
    read: { path: '/sessions/{id}', session_result: 'session', messages_result: 'messages' }, send: { path: '/sessions/{id}/messages', method: 'POST', body: { content: '{text}' } } },
  message: { id: 'id' }, session: { can_send: 'can_resume' } }
test('pagination, exact session ids, encoded paths and unmodified message text', async () => {
  const calls = []
  const api = httpSessions(profile, {}, { env: { PROVIDER_TOKEN: 'private-value' }, fetch: async (url, options) => {
    calls.push({ url, options })
    return Response.json(options.method === 'POST' ? {} : url.pathname === '/sessions' ? { sessions: [{ id: url.search ? 'second' : 'first' }], next: url.search ? null : 'page2' } : { session: { id: 'slash/id' }, messages: [{ id: 'message1', role: 'assistant', content: 'History' }] })
  } })
  assert.deepEqual((await api.list()).map(s => s.id), ['first', 'second'])
  assert.equal((await api.read('slash/id')).items[0].text, 'History')
  const text = 'line one\n$HOME `literal` 中文'
  await api.send('slash/id', { text })
  assert.equal(calls.at(-1).url.pathname, '/sessions/slash%2Fid/messages')
  assert.equal(JSON.parse(calls.at(-1).options.body).content, text)
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer private-value')
  assert.equal(calls.at(-1).options.redirect, 'error')
  api.stop()
})
test('credentials and server response content never enter error messages', async () => {
  const api = httpSessions(profile, {}, { env: { PROVIDER_TOKEN: 'private-value' }, fetch: async () => new Response('secret server content private-value', { status: 401 }) })
  await assert.rejects(api.list(), e => e.code === 'unauthorized' && !/private-value|secret server/.test(e.message))
  api.stop()
})
test('a lost write reply is marked unknown and is never automatically retried', async () => {
  let calls = 0
  const api = httpSessions(profile, {}, { env: { PROVIDER_TOKEN: 'private-value' }, fetch: async () => { calls++; throw new Error('connection dropped') } })
  await assert.rejects(api.send('original', { text: 'Follow up' }), e => e.data.delivered === 'unknown')
  assert.equal(calls, 1); api.stop()
})
test('a route cannot send a credential to a different origin', async () => {
  let calls = 0
  const api = httpSessions({ ...profile, routes: { ...profile.routes, list: { path: '//other.example/sessions' } } }, {}, { fetch: async () => { calls++ } })
  await assert.rejects(api.list(), /configured origin/); assert.equal(calls, 0); api.stop()
})
test('template expansion preserves values in request bodies', () => {
  assert.deepEqual(expand({ content: '{text}', enabled: '{enabled}', omitted: '{missing}' }, { text: 'a/b\n', enabled: false }), { content: 'a/b\n', enabled: false })
})
test('account context and separate message pagination preserve complete history order', async () => {
  const p = { ...profile, context: { path: '/identity', result: 'identity' }, routes: { ...profile.routes,
    read: { path: '/sessions/{id}', session_result: 'session', messages: { path: '/history/{id}', query: { owner: '{context.owner}', cursor: '{cursor}' }, result: 'messages', cursor_field: 'next', order: 'desc' } } } }
  const api = httpSessions(p, {}, { env: { PROVIDER_TOKEN: 'token' }, fetch: async url => {
    if (url.pathname === '/identity') return Response.json({ identity: { owner: 'current-account' } })
    if (url.pathname.startsWith('/sessions/')) return Response.json({ session: { id: 'original' } })
    assert.equal(url.searchParams.get('owner'), 'current-account')
    return Response.json({ messages: [{ id: url.searchParams.has('cursor') ? 'older' : 'newer', role: 'assistant', content: 'Reply' }], next: url.searchParams.has('cursor') ? null : 'older-page' })
  } })
  assert.deepEqual((await api.read('original')).items.map(i => i.id), ['older', 'newer']); api.stop()
})
test('int64 context fields preserve their exact numeric bytes in the request body', async () => {
  let body
  const p = { ...profile, context_values: { device: { env: 'DEVICE_ID', as: 'integer' } }, routes: { ...profile.routes, send: { path: '/messages', method: 'POST', body: { device_id: '{context.device}', content: '{text}' } } } }
  const api = httpSessions(p, {}, { env: { PROVIDER_TOKEN: 'token', DEVICE_ID: '9007199254740993' }, fetch: async (_, options) => { body = options.body; return Response.json({}) } })
  await api.send('original', { text: 'message' })
  assert.ok(body.includes('"device_id":9007199254740993'))
  assert.ok(!body.includes('9007199254740992')); api.stop()
})
