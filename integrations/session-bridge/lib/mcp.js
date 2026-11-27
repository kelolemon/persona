import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

// Each authenticated route belongs to one assistant worker. No hub credentials enter the worker.
export function createAssistantMcp({ tools, call }) {
  const stats = { initialize: 0, list: 0, call: 0, unauthorized: 0 }
  const routes = new Map(), server = createServer(async (req, res) => {
    const route = routes.get(req.url), supplied = Buffer.from(String(req.headers.authorization || ''))
    if (!route) { res.writeHead(404).end(); return }
    const expected = Buffer.from(`Bearer ${route.token}`)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { stats.unauthorized++; res.writeHead(401).end(); return }
    if (req.method === 'DELETE') { res.writeHead(204).end(); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    try {
      let size = 0; const chunks = []
      for await (const chunk of req) { size += chunk.length; if (size > 2 * 1024 * 1024) { res.writeHead(413).end(); return }; chunks.push(chunk) }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (message.id === undefined) { res.writeHead(202).end(); return }
      let result
      if (message.method === 'initialize') { stats.initialize++; result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'persona', version: '0.2.0' } } }
      else if (message.method === 'ping') result = {}
      else if (message.method === 'tools/list') { stats.list++; result = { tools: await tools(route.session) } }
      else if (message.method === 'tools/call') {
        stats.call++
        if (routes.get(req.url) !== route) throw new Error('worker route expired')
        const value = await call(route.session, message.params?.name, message.params?.arguments ?? {})
        result = { content: (value.content ?? []).map(c => c.type === 'image' ? { ...c, mimeType: c.mimeType ?? c.mime_type ?? 'image/png' } : c), isError: value.is_error === true || value.isError === true }
      } else { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unsupported MCP method' } })); return }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    } catch { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Assistant tool request failed' })) }
  })
  let opening
  return {
    stats,
    async allocate(session) {
      opening ??= new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      await opening
      const path = `/mcp/${randomBytes(24).toString('hex')}`, token = randomBytes(32).toString('hex')
      routes.set(path, { token, session })
      return { url: `http://127.0.0.1:${server.address().port}${path}`, token, release() { routes.delete(path) } }
    },
    stop() { routes.clear(); server.closeAllConnections(); server.close() },
  }
}
