import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { RpcError } from '../../runtime-sdk/index.js'
import { fingerprint } from './map.js'

// Only delivery fingerprints and provider IDs are persisted, never message content or credentials.
export class Ledger {
  constructor(path) { this.path = path; this.entries = {}; this.chain = Promise.resolve(); this.loaded = false }
  async load() {
    if (this.loaded) return
    try { this.entries = JSON.parse(await readFile(this.path, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw new Error('delivery ledger could not be read; repair it before sending') }
    this.loaded = true
  }
  async save() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(this.entries), { mode: 0o600 }); await rename(tmp, this.path)
  }
  run(key, payload, operation) {
    const job = this.chain.then(async () => {
      await this.load()
      const digest = fingerprint(payload), previous = this.entries[key]
      if (previous) {
        if (previous.digest !== digest) throw new RpcError('message id was reused with different input', 'invalid_input')
        if (previous.status === 'done') return previous.result
        throw new RpcError('previous delivery was not confirmed; check the provider conversation before resending', 'delivery_unknown', { delivered: 'unknown' })
      }
      for (const [id, entry] of Object.entries(this.entries)) if (entry.status === 'done' && Date.now() - entry.at > 30 * 86400_000) delete this.entries[id]
      if (Object.keys(this.entries).length >= 10_000) throw new Error('delivery ledger is full; archive confirmed entries before sending')
      this.entries[key] = { digest, status: 'pending', at: Date.now() }
      await this.save() // A crash from this point onwards cannot silently resend the message.
      let result
      try { result = await operation() } catch (err) {
        if (err?.data?.delivered !== 'unknown') { delete this.entries[key]; await this.save() }
        throw err
      }
      this.entries[key] = { digest, status: 'done', at: Date.now(), result }
      try { await this.save() } catch { throw new RpcError('provider accepted the request but the delivery receipt could not be saved', 'delivery_unknown', { delivered: 'unknown' }) }
      return result
    })
    this.chain = job.catch(() => {}); return job
  }
}
