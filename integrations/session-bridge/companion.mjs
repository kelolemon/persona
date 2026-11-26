#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { dirname, join } from 'node:path'
import { configPath, loadConfig } from './lib/config.js'
import { createSessionBridge } from './lib/runtime.js'

const { values } = parseArgs({ options: { config: { type: 'string' }, socket: { type: 'string' }, check: { type: 'boolean' }, profile: { type: 'string' } } })
const path = values.config ?? configPath()
const config = await loadConfig(path)
const profiles = config.profiles.filter(p => !values.profile || p.id === values.profile)
if (!profiles.length) throw new Error('the selected provider does not exist')
const bridges = profiles.map(profile => createSessionBridge(profile, { stateDir: join(dirname(path), 'session-bridge-receipts'),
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
await Promise.all(bridges.map(bridge => bridge.start()))
const connectionDeadline = Date.now() + 10_000
while (Date.now() < connectionDeadline && !bridges.every(bridge => bridge.runtime.ready)) await new Promise(resolve => setTimeout(resolve, 100))
process.stderr.write(`persona-session-bridge: ${bridges.filter(bridge => bridge.runtime.ready).length}/${bridges.length} providers registered with Persona; open Agents to view them\n`)
const alive = setInterval(() => {}, 1 << 30)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  clearInterval(alive); void Promise.all(bridges.map(bridge => bridge.stop())).finally(() => process.exit(0))
})
