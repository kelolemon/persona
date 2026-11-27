import { randomUUID } from 'node:crypto'
import { RpcError } from '../../runtime-sdk/index.js'

// Native desktop fetch owns signing and cookies. Credentials never leave its renderer.
export function createNativeFetcher(rpc, { origins, accountExpression, accountId }) {
  const allowed = new Set(origins), binding = `__persona_fetch_${randomUUID().replaceAll('-', '')}`
  const requests = new Map(); let opening, stopped = false, owner = accountId
  const failure = request => new RpcError('native desktop request was interrupted', request.method === 'GET' ? 'not_running' : 'delivery_unknown', request.method === 'GET' ? {} : { delivered: 'unknown' })
  function finish(id, error) {
    const request = requests.get(id); if (!request) return
    requests.delete(id); request.cleanup()
    if (error) { request.reject(error); if (request.headers) request.stream.error(error) }
    else request.stream.close()
  }
  const notification = message => {
    if (message.method === 'Runtime.executionContextsCleared') { disconnect(); return }
    if (message.method !== 'Runtime.bindingCalled' || message.params?.name !== binding) return
    let event; try { event = JSON.parse(message.params.payload) } catch { return }
    const request = requests.get(event.id); if (!request) return
    if (event.kind === 'headers') {
      request.headers = true
      request.resolve(new Response([204, 205, 304].includes(event.status) ? null : request.body, { status: event.status, statusText: event.statusText, headers: event.headers }))
    } else if (event.kind === 'chunk') request.stream.enqueue(Buffer.from(event.data, 'base64'))
    else if (event.kind === 'end') finish(event.id)
    else if (event.kind === 'error') finish(event.id, failure(request))
  }
  const disconnect = () => { for (const [id, request] of requests) finish(id, failure(request)) }
  rpc.on('notification', notification); rpc.on('disconnect', disconnect)
  const evaluate = async expression => {
    const result = await rpc.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new RpcError('native desktop operation is unavailable', 'not_running')
    return result.result?.value
  }
  async function open() {
    opening ??= rpc.call('Runtime.addBinding', { name: binding }).catch(e => { opening = undefined; throw e })
    await opening
    const identity = await evaluate(accountExpression)
    if (!identity || identity === '0') throw new RpcError('sign in to the original desktop account', 'unauthorized')
    if (owner && owner !== identity) throw new RpcError('original desktop account changed', 'unauthorized')
    owner = identity
  }
  const fetcher = async (input, options = {}) => {
    const url = new URL(String(input)), method = (options.method || 'GET').toUpperCase()
    if (!allowed.has(url.origin) || url.username || url.password) throw new RpcError('native request changes the configured service', 'invalid_input')
    if (stopped) throw new RpcError('native desktop fetch stopped', 'not_running')
    await open()
    if (stopped) throw new RpcError('native desktop fetch stopped', 'not_running')
    if (options.signal?.aborted) throw options.signal.reason
    const headers = Object.fromEntries(new Headers(options.headers).entries())
    // Auth always comes from the original application, including its anti-forgery headers.
    for (const key of ['cookie', 'authorization', 'x-tt-passport-csrf-token']) delete headers[key]
    const id = randomUUID(), controllerKey = `${binding}_controllers`
    return new Promise((resolve, reject) => {
      let stream
      const abort = () => { void evaluate(`globalThis[${JSON.stringify(controllerKey)}]?.get(${JSON.stringify(id)})?.abort()`).catch(() => {}); finish(id, method === 'GET' ? options.signal?.reason || failure({ method }) : failure({ method })) }
      const body = new ReadableStream({ start(c) { stream = c }, cancel() { abort() } })
      requests.set(id, { method, resolve, reject, stream, body, headers: false, cleanup: () => options.signal?.removeEventListener('abort', abort) })
      options.signal?.addEventListener('abort', abort, { once: true })
      const request = { id, url: url.href, method, headers, body: options.body, owner }
      const script = `(() => {
        const q=${JSON.stringify(request)}, emit=e=>globalThis[${JSON.stringify(binding)}](JSON.stringify({id:q.id,...e}));
        const controllers=globalThis[${JSON.stringify(controllerKey)}]??=new Map(), controller=new AbortController();controllers.set(q.id,controller);
        (async()=>{try{if((${accountExpression})!==q.owner)throw new Error('account changed');const r=await fetch(q.url,{method:q.method,headers:q.headers,body:q.body,credentials:'include',redirect:'error',signal:controller.signal});
          emit({kind:'headers',status:r.status,statusText:r.statusText,headers:{'content-type':r.headers.get('content-type')||''}});
          const reader=r.body?.getReader();if(reader)for(;;){const {done,value}=await reader.read();if(done)break;for(let offset=0;offset<value.length;offset+=32768){const bytes=value.subarray(offset,offset+32768);emit({kind:'chunk',data:btoa(String.fromCharCode(...bytes))});}}
          emit({kind:'end'});
        }catch{emit({kind:'error'});}finally{controllers.delete(q.id);}})();return true;
      })()`
      void evaluate(script).catch(() => finish(id, failure({ method })))
    })
  }
  fetcher.stop = async () => {
    stopped = true
    await evaluate(`(()=>{const m=globalThis[${JSON.stringify(`${binding}_controllers`)}];if(m)for(const c of m.values())c.abort();delete globalThis[${JSON.stringify(`${binding}_controllers`)}];return true})()`).catch(() => {})
    disconnect(); rpc.removeListener('notification', notification); rpc.removeListener('disconnect', disconnect)
    await rpc.call('Runtime.removeBinding', { name: binding }).catch(() => {})
  }
  fetcher.owner = () => owner
  return fetcher
}
