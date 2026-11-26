import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { browserSessions } from '../lib/browser.js'

const binary = process.env.PERSONA_BRIDGE_CHROME
if (!binary) throw new Error('set PERSONA_BRIDGE_CHROME to a Chromium executable')
const dir = await mkdtemp(join(tmpdir(), 'persona-desktop-e2e-'))
const html = `<!doctype html><html><head><style>.text{white-space:pre-wrap}</style></head><body>
<div id="sessions"></div><button id="new">New conversation</button><div id="messages"></div>
<textarea id="input"></textarea><button id="send" disabled>Send</button>
<script>
let current='existing', serial=0, rows=[{id:'existing',title:'Existing conversation'}];
const logs=new Map([['existing',[{id:'earlier-user',role:'user',text:'Earlier question'},{id:'earlier-reply',role:'assistant',text:'Earlier answer'}]]]);
function draw(){
 document.querySelector('#sessions').replaceChildren();
 for(const row of rows){const e=document.createElement('div');e.dataset.conversationId=row.id;e.dataset.conversationActive=row.id===current?'true':'false';e.textContent=row.title;e.onclick=()=>{current=row.id;history.replaceState(null,'','/chat/'+current);draw()};document.querySelector('#sessions').append(e)}
 document.querySelector('#messages').replaceChildren();
 for(const msg of logs.get(current)||[]){const wrapper=document.createElement('div');wrapper.dataset.role=msg.role;const body=document.createElement('div');body.dataset.messageId=msg.id;body.className='text';body.textContent=msg.text;wrapper.append(body);document.querySelector('#messages').append(wrapper)}
}
document.querySelector('#input').oninput=e=>document.querySelector('#send').disabled=!e.target.value;
document.querySelector('#new').onclick=()=>{if(location.search.includes('broken'))return;current=null;history.replaceState(null,'','/chat/new');draw()};
document.querySelector('#send').onclick=()=>{const input=document.querySelector('#input'),text=input.value;if(!current){current='new-'+(++serial);rows.push({id:current,title:'New conversation'});logs.set(current,[]);history.replaceState(null,'','/chat/'+current)}logs.get(current).push({id:'user-'+serial+'-'+logs.get(current).length,role:'user',text},{id:'answer-'+serial+'-'+logs.get(current).length,role:'assistant',text:'Reply: '+text});input.value='';document.querySelector('#send').disabled=true;draw()};draw();
</script></body></html>`
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/chat/existing`
const child = spawn(binary, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', url], { stdio: 'ignore' })
let api
try {
  const deadline = Date.now() + 15_000
  let port
  while (Date.now() < deadline && !port) {
    try { port = Number((await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]) } catch {}
    if (!port) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(port, 'isolated browser did not start')
  const profile = { id: 'synthetic', endpoint: `http://127.0.0.1:${port}`, target_url: url.split('/chat')[0], selectors: {
    session: '[data-conversation-id]', session_id: 'data-conversation-id', message: '[data-message-id]', message_id: 'data-message-id',
    user: '[data-role=user]', text: '', input: '#input', send: '#send', new: '#new', new_path: '^/chat/new$',
  } }
  api = browserSessions(profile)
  let rows
  while (Date.now() < deadline) {
    try { rows = await api.list(); if (rows.length) break } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(rows[0].id, 'existing')
  const original = await api.read('existing')
  assert.deepEqual(original.items.map(i => i.role), ['user', 'assistant'])
  const created = await api.create({ prompt: 'First message' })
  assert.notEqual(created.id, 'existing')
  await api.send(created.id, { text: 'Second message\nwith a new line' })
  const history = await api.read(created.id)
  assert.equal(history.items.length, 4)
  assert.equal(history.items[2].text, 'Second message\nwith a new line')
  assert.equal((await api.read('existing')).items.length, 2)
  await assert.rejects(api.read(created.id, { passive: true }))
  api.stop(); api = undefined
  const target = (await (await fetch(profile.endpoint + '/json/list')).json()).find(t => t.url.startsWith(profile.target_url))
  const { websocket } = await import('../lib/rpc.js')
  const peer = await websocket(target.webSocketDebuggerUrl)
  await peer.call('Runtime.evaluate', { expression: "history.replaceState(null,'','/chat/existing?broken=1')", returnByValue: true }); peer.close()
  api = browserSessions({ ...profile, selectors: { ...profile.selectors, new_path: undefined } })
  await assert.rejects(api.create({ prompt: 'Must not enter the old conversation' }))
  assert.equal((await api.read('existing')).items.length, 2)
  console.log('desktop bridge e2e: PASS (history, new identity, continuation, failed-new guard)')
} catch (err) {
  console.error('desktop bridge e2e: FAIL', err.message); process.exitCode = 1
} finally {
  api?.stop(); child.kill('SIGKILL'); server.close(); await rm(dir, { recursive: true, force: true })
}
