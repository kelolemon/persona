import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const configPath = () => join(process.env.PERSONA_HOME || join(homedir(), '.persona'), 'session-bridge.json')
export function at(value, path) {
  return path ? String(path).split('.').reduce((v, k) => v?.[k], value) : value
}
export const scalar = value => typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value) ? value.rawJSON : String(value)
export function expand(value, data) {
  if (typeof value === 'string') {
    const match = value.match(/^\{([\w.]+)\}$/)
    if (match) return at(data, match[1])
    return value.replace(/\{([\w.]+)\}/g, (_, key) => encodeURIComponent(scalar(at(data, key) ?? '')))
  }
  if (Array.isArray(value)) return value.map(v => expand(v, data))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, data)]).filter(([, v]) => v !== undefined))
  return value
}
export async function loadConfig(path = configPath()) {
  const config = JSON.parse(await readFile(path, 'utf8'))
  if (!Array.isArray(config.profiles) || !config.profiles.length) throw new Error('profiles must contain at least one conversation provider')
  const ids = new Set()
  for (const p of config.profiles) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(p.id ?? '') || ids.has(p.id)) throw new Error('each profile needs a unique id containing letters, digits, underscores or dashes')
    ids.add(p.id)
    if (!['app-server', 'http', 'browser'].includes(p.type)) throw new Error(`${p.id}: unsupported transport`)
    if (p.assistant && p.type !== 'app-server') throw new Error(`${p.id}: assistant support requires a verified app-server backend`)
    if (typeof p.name !== 'string' || !p.name.trim()) throw new Error(`${p.id}: name is required`)
    if (p.type === 'app-server' && (typeof p.command !== 'string' || !Array.isArray(p.args))) throw new Error(`${p.id}: command and args are required`)
    if (p.external_queue && (typeof p.external_queue.command !== 'string' || !Array.isArray(p.external_queue.args) || !p.external_queue.args.includes('{id}') || !p.external_queue.args.includes('{text}'))) throw new Error(`${p.id}: external_queue needs a command and separate id/text arguments`)
    if (p.type === 'http') {
      const u = new URL(p.base_url)
      if (u.username || u.password || !['http:', 'https:'].includes(u.protocol)) throw new Error(`${p.id}: invalid base_url`)
      if (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error(`${p.id}: HTTP is restricted to loopback`)
      for (const name of ['list', 'read']) if (!p.routes?.[name]?.path) throw new Error(`${p.id}: routes.${name} is required`)
      for (const route of p.context ? (Array.isArray(p.context) ? p.context : [p.context]) : []) if (route.method && route.method !== 'GET') throw new Error(`${p.id}: context routes must be read-only GET requests`)
    }
    if (p.type === 'browser') {
      const u = new URL(p.endpoint)
      if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.username || u.password) throw new Error(`${p.id}: desktop debugging endpoint must use loopback HTTP`)
      for (const key of ['session', 'session_id', 'message', 'message_id', 'user', 'text', 'input', 'send', 'new']) if (!p.selectors?.[key]) throw new Error(`${p.id}: selectors.${key} is required`)
      if (!p.target_url) throw new Error(`${p.id}: target_url is required`)
      if (p.new_url) {
        const from = new URL(p.target_url), to = new URL(p.new_url)
        if (from.protocol !== to.protocol || from.hostname !== to.hostname || from.port !== to.port) throw new Error(`${p.id}: new_url must stay on the configured desktop origin`)
      }
    }
  }
  return config
}
export async function secret(ref, env = process.env) {
  if (!ref) return ''
  if (ref.env) {
    if (!env[ref.env]) throw new Error(`credential environment variable ${ref.env} is empty`)
    return env[ref.env]
  }
  if (ref.file && ref.field) {
    const file = ref.file.replace(/^~(?=\/)/, homedir())
    const v = at(JSON.parse(await readFile(file, 'utf8')), ref.field)
    if (typeof v !== 'string' || !v) throw new Error('credential is missing from the configured file')
    return v
  }
  throw new Error('credentials must reference an environment variable or a local JSON file field')
}
