import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { RpcError } from '../../runtime-sdk/index.js'

export const permissionModes = ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']
export function permissionPolicy(mode = 'default', memoryDir = '') {
  if (!permissionModes.includes(mode)) throw new RpcError('unsupported permission mode', 'invalid_input')
  const approvalPolicy = mode === 'bypassPermissions' ? 'never' : mode === 'auto' ? 'on-request' : 'untrusted'
  const sandboxPolicy = mode === 'plan' ? { type: 'readOnly', networkAccess: false }
    : mode === 'bypassPermissions' ? { type: 'dangerFullAccess' }
    : { type: 'workspaceWrite', networkAccess: mode !== 'auto', writableRoots: memoryDir ? [memoryDir] : [] }
  return { approvalPolicy, sandboxPolicy }
}
export function startPermissions(mode) {
  const { approvalPolicy, sandboxPolicy } = permissionPolicy(mode)
  return { approvalPolicy, sandbox: sandboxPolicy.type === 'readOnly' ? 'read-only' : sandboxPolicy.type === 'dangerFullAccess' ? 'danger-full-access' : 'workspace-write' }
}

// Persist requested modes before activation so an uncertain acknowledgement cannot drop read-only on restart.
// Never store prompts, account credentials or environment values.
export class PermissionStore {
  constructor(path) { this.path = path; this.values = new Map(); this.opening = null; this.saving = Promise.resolve() }
  async load() {
    this.opening ??= (async () => {
      try {
        const entries = JSON.parse(await readFile(this.path, 'utf8'))
        if (!Array.isArray(entries) || entries.length > 10_000) throw new Error('invalid permission metadata')
        const values = new Map()
        for (const entry of entries) {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || !permissionModes.includes(entry[1]) || values.has(entry[0])) throw new Error('invalid permission metadata')
          values.set(entry[0], entry[1])
        }
        this.values = values
      } catch (error) { if (error.code !== 'ENOENT') throw new RpcError('session permission metadata could not be read; no message was sent', 'readonly_unsupported') }
    })()
    return this.opening
  }
  get(id) { return this.values.get(id) }
  async set(id, mode) {
    await this.load()
    if (mode !== undefined) permissionPolicy(mode)
    const job = this.saving.then(async () => {
      const next = new Map(this.values)
      if (mode === undefined) next.delete(id); else next.set(id, mode)
      if (next.size > 10_000) throw new Error('session permission metadata is full')
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      const tmp = `${this.path}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify([...next]), { mode: 0o600 }); await rename(tmp, this.path)
      this.values = next
    })
    this.saving = job.catch(() => {}); return job
  }
}
