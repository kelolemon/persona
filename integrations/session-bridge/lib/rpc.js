import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { RpcError } from '../../runtime-sdk/index.js'

// Unlike runtime.sock, app servers and browser debugging use JSON-RPC envelopes.
export class JsonRpc extends EventEmitter {
  constructor(write, close = () => {}, timeout = 30_000) {
    super(); this.write = write; this.closeTransport = close; this.timeout = timeout; this.pending = new Map(); this.serial = 0; this.closed = false
  }
  call(method, params = {}) {
    if (this.closed) return Promise.reject(new RpcError('provider disconnected', 'not_running'))
    const id = ++this.serial
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(`provider did not acknowledge ${method}`, 'delivery_unknown', { delivered: 'unknown' }))
      }, this.timeout)
      this.pending.set(id, { resolve, reject, timer })
      try { this.write({ jsonrpc: '2.0', id, method, params }) } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) }
    })
  }
  notify(method, params = {}) { this.write({ jsonrpc: '2.0', method, params }) }
  reply(id, result) { this.write({ jsonrpc: '2.0', id, result }) }
  reject(id, message) { this.write({ jsonrpc: '2.0', id, error: { code: -32601, message } }) }
  receive(msg) {
    if (msg.method) { this.emit(msg.id === undefined ? 'notification' : 'request', msg); return }
    const pending = this.pending.get(msg.id)
    if (!pending) return
    this.pending.delete(msg.id); clearTimeout(pending.timer)
    if (msg.error) pending.reject(new RpcError(msg.error.message || 'provider rejected request', 'provider_error', { provider_code: msg.error.code }))
    else pending.resolve(msg.result)
  }
  disconnect() {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new RpcError('provider disconnected before acknowledgement', 'delivery_unknown', { delivered: 'unknown' })) }
    this.pending.clear(); this.emit('disconnect')
  }
  close() { this.disconnect(); this.closeTransport() }
}
export async function stdio(profile, options = {}) {
  const child = (options.spawn ?? spawn)(profile.command, profile.args, { cwd: profile.cwd, env: { ...process.env, ...profile.env }, stdio: ['pipe', 'pipe', 'pipe'], shell: false })
  const rpc = new JsonRpc(msg => child.stdin.write(JSON.stringify(msg) + '\n'), () => child.kill(), profile.timeout_ms)
  rpc.pid = child.pid
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => { try { rpc.receive(JSON.parse(line)) } catch {} })
  // Provider diagnostics can contain prompts or credentials. Keep them out of bridge logs.
  child.stderr.on('data', () => {})
  child.on('error', () => rpc.disconnect()); child.on('exit', () => { lines.close(); rpc.disconnect() })
  child.stdin.on('error', () => rpc.disconnect())
  return rpc
}
export async function websocket(url, options = {}) {
  const socket = new (options.WebSocket ?? WebSocket)(url)
  // Chrome's debugger protocol uses JSON envelopes but rejects the JSON-RPC version field.
  const rpc = new JsonRpc(msg => { const { jsonrpc, ...frame } = msg; socket.send(JSON.stringify(frame)) }, () => socket.close(), options.timeout_ms)
  socket.addEventListener('message', e => { try { rpc.receive(JSON.parse(String(e.data))) } catch {} })
  socket.addEventListener('close', () => rpc.disconnect()); socket.addEventListener('error', () => rpc.disconnect())
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('provider connection timed out')) }, options.timeout_ms ?? 10_000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('provider connection failed')) }, { once: true })
  })
  return rpc
}
