import { createHash } from 'node:crypto'
import { at } from './config.js'

export function time(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
  const n = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : value
  const d = new Date(n ?? 0)
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString()
}
export function text(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter(b => b?.type === 'text' || b?.type === 'input_text').map(b => b.text ?? '').join('')
  return ''
}
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20)
// Node accepts only letters, digits, dots, underscores and dashes in runtime session IDs.
// Keep arbitrary provider IDs separate from the stable identity exposed to Persona.
export const bridgeSessionId = (profile, id) => `sb-${profile}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}`
export function normalizeSession(s, mapping = {}) {
  const read = (key, fallback) => at(s, mapping[key] ?? fallback)
  const id = read('id', 'id')
  if (id === undefined || id === null || String(id) === '') throw new Error('provider returned a session without an id')
  const status = read('status', 'status')
  const denied = mapping.can_send && read('can_send') === false
  return { id: String(id), title: read('title', 'title') || 'Conversation', cwd: read('cwd', 'cwd') || '',
    updated_at: time(read('updated_at', 'updated_at')), started_at: time(read('started_at', 'created_at')),
    status: mapping.statuses?.[status] ?? (['working', 'blocked', 'idle', 'offline', 'done'].includes(status) ? status : 'done'),
    can_send: !denied, model: read('model', 'model') || undefined, raw: s }
}
export function messageItems(messages, mapping = {}) {
  return messages.flatMap((m, i) => {
    const role = at(m, mapping.role ?? 'role')
    const content = at(m, mapping.text ?? 'content')
    const id = at(m, mapping.id ?? 'id')
    if (id === undefined || id === null || id === '') throw new Error('provider returned a message without a stable id')
    const item = { id: String(id), seq: i + 1, ts: time(at(m, mapping.ts ?? 'created_at')) }
    if (role === 'tool') return [{ ...item, role: 'user', kind: 'tool_result', tool_use_id: m.tool_call_id, text: text(content), is_error: m.is_error === true }]
    if (!['user', 'assistant', 'system'].includes(role)) return []
    const out = [{ ...item, role, kind: 'text', text: text(content) }]
    for (const call of m.tool_calls ?? []) out.push({ ...item, id: `${id}:${call.id}`, role: 'assistant', kind: 'tool_use', tool_use_id: call.id, tool_name: call.function?.name ?? call.name, tool_input: call.function?.arguments ?? call.arguments })
    return out
  })
}
export function threadItems(thread) {
  let seq = 0
  return (thread.turns ?? []).flatMap(turn => {
    const items = (turn.items ?? []).flatMap(item => {
    const base = { id: String(item.id), seq: ++seq, ts: time(turn.createdAt ?? item.createdAt ?? thread.createdAt) }
    if (item.type === 'userMessage') return [{ ...base, role: 'user', kind: 'text', text: text(item.content) }]
    if (item.type === 'agentMessage') return [{ ...base, role: 'assistant', kind: 'text', text: item.text ?? '', phase: item.phase }]
    if (item.type === 'reasoning') return [{ ...base, role: 'assistant', kind: 'thinking', text: (item.summary ?? item.content ?? []).map(text).join('\n') }]
    if (item.type === 'commandExecution') return [
      { ...base, role: 'assistant', kind: 'tool_use', tool_use_id: item.id, tool_name: 'Bash', tool_input: { command: item.command, cwd: item.cwd } },
      ...(item.status === 'inProgress' ? [] : [{ ...base, id: `${item.id}:result`, role: 'user', kind: 'tool_result', tool_use_id: item.id, text: item.aggregatedOutput ?? '', is_error: item.exitCode !== null && item.exitCode !== undefined && item.exitCode !== 0 }]),
    ]
    if (item.type === 'mcpToolCall') return [
      { ...base, role: 'assistant', kind: 'tool_use', tool_use_id: item.id, tool_name: item.tool, tool_input: item.arguments },
      ...(item.status === 'inProgress' ? [] : [{ ...base, id: `${item.id}:result`, role: 'user', kind: 'tool_result', tool_use_id: item.id, text: text(item.result?.content) || JSON.stringify(item.error ?? item.result ?? ''), is_error: !!item.error }]),
    ]
    if (item.type === 'fileChange') return [{ ...base, role: 'assistant', kind: 'tool_use', tool_use_id: item.id, tool_name: 'Edit', tool_input: { changes: item.changes } }]
    if (item.type === 'webSearch') return [{ ...base, role: 'assistant', kind: 'tool_use', tool_use_id: item.id, tool_name: 'WebSearch', tool_input: { query: item.query } }]
    return [{ ...base, role: 'system', kind: 'notice', text: item.type ?? 'Provider event' }]
    })
    if (turn.status === 'failed') items.push({ id: `${turn.id}:error`, seq: ++seq, ts: time(turn.createdAt ?? thread.createdAt), role: 'system', kind: 'notice', text: turn.error?.message || 'Assistant turn failed' })
    return items
  })
}
