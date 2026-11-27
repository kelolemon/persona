#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { dirname, join } from 'node:path'
import { configPath, loadConfig } from './lib/config.js'
import { createSessionBridge } from './lib/runtime.js'
import { createAssistantBridge } from './lib/assistant.js'

const { values } = parseArgs({ options: { config: { type: 'string' }, socket: { type: 'string' }, check: { type: 'boolean' }, profile: { type: 'string' } } })
const path = values.config ?? configPath()
const config = await loadConfig(path)
const profiles = config.profiles.filter(p => !values.profile || p.id === values.profile)
if (!profiles.length) throw new Error('the selected provider does not exist')
const assistants = values.check ? [] : profiles.filter(p => p.assistant).map(profile => createAssistantBridge(profile, { stateDir: join(dirname(path), 'session-bridge-assistants'), runtimeOptions: values.socket ? { socketPath: values.socket } : {} }))
const bridges = profiles.map(profile => createSessionBridge(profile, { stateDir: join(dirname(path), 'session-bridge-receipts'),
  ignoreSession: id => assistants.some(bridge => [...bridge.sessions.values()].some(session => session.native === id)),
  log: message => process.stderr.write(`persona-session-bridge: ${message}\n`), runtimeOptions: values.socket ? { socketPath: values.socket } : {} }))
if (values.check) {
  let failed = false
  for (const [i, bridge] of bridges.entries()) {
    try { const rows = await bridge.provider.list(); process.stderr.write(`${profiles[i].name}: ${rows.length} conversation(s) available\n`) }
    catch (err) { failed = true; process.stderr.write(`provider unavailable: ${err.code ?? 'connection or configuration error'}\n`) }
    finally { await bridge.stop() }
  }
  process.exit(failed ? 1 : 0)
}
const all = [...bridges, ...assistants]
await Promise.all(all.map(bridge => bridge.start()))
const connectionDeadline = Date.now() + 10_000
while (Date.now() < connectionDeadline && !all.every(bridge => bridge.runtime.ready)) await new Promise(resolve => setTimeout(resolve, 100))
process.stderr.write(`persona-session-bridge: ${all.filter(bridge => bridge.runtime.ready).length}/${all.length} providers registered with Persona\n`)
const alive = setInterval(() => {}, 1 << 30)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  clearInterval(alive); void Promise.all(all.map(bridge => bridge.stop())).finally(() => process.exit(0))
})
