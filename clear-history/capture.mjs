// Run from the built Linux checkout with node clear-history/capture.mjs.
// Use a fresh, network-isolated Playwright container with no mounts or host credentials.
// Install with npm ci --ignore-scripts, then npm run build. Point Playwright's
// headless-shell directory at the bundled revision 1243 if it expects 1248.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Session } from 'node:inspector'
import { DatabaseSync } from 'node:sqlite'
import { resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const head = 'd85b27ba416bbe32c29091298dfdade77d530f03'
const image = 'mcr.microsoft.com/playwright@sha256:a0f4498920a5dbac63196d9140ed738ef00470f27e2e74029abd8850b7bd5717'
const dir = import.meta.dirname
const first = 'Review the spring launch brief.'
const second = 'Focus on the gallery layout.'
const later = 'Start a separate plan for the autumn workshop.'
const summary = 'Spring project summary for the gallery.'
const other = 'Draft a weekly readership report.'
const probe = '/tmp/clear-history-probe.jsonl'
assert.equal(process.platform, 'linux')

// Observe the actual Turn at entry to the fake engine. No listening socket,
// raw prompt, session material or app changes. The condition always returns false.
if (basename(process.argv[1] || '') === 'server.js' && process.env.TUCANO_FAKE_ENGINES === '1') {
  const session = new Session()
  session.connect()
  const file = resolve('out/main/core.js')
  const lines = readFileSync(file, 'utf8').split('\n')
  const lineNumber = lines.findIndex(line => line.includes('let last = lastMessage(turn.prompt)'))
  assert.ok(lineNumber >= 0)
  const post = (method, params) => new Promise((ok, fail) =>
    session.post(method, params, (err, value) => err ? fail(err) : ok(value)))
  await post('Debugger.enable', {})
  await post('Debugger.setBreakpointByUrl', {
    url: pathToFileURL(file).href, lineNumber,
    condition: `(process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(probe)},
      JSON.stringify(${JSON.stringify([first,second,summary,later])}.map(s =>
        (turn.system + '\\n' + turn.prompt).includes(s))) + '\\n'), false)`
  })
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const ui = (args, input) => spawnSync(process.execPath, ['scripts/ui.mjs', ...args], {
    input, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '--import=' + import.meta.url }
  })
  assert.ok(!existsSync(probe), 'Use a fresh container')
  assert.ok(!existsSync(dir + '/frames'), 'Use an empty output directory')
  const stop = ui(['stop'])
  assert.match(stop.stdout, /not open/)
  try {
    const result = ui(['run','--size','1440x900','--locale','en-US','--seed','1','--timeout','90','--out',dir+'/frames'],
      'return await (await import(' + JSON.stringify(import.meta.url) + ')).capture({page,context,app,still,shot})')
    if (result.status !== 0) throw Error(result.stderr || 'UI driver failed')
    assert.doesNotMatch(result.stdout, /page errors:/)
    console.log(result.stdout)
  } finally { ui(['stop']) }
}

// Only for creating a temporary team member, through the same local API as the UI.
const rpc = async (p,method,params)=>p.evaluate(({method,params})=>new Promise((resolve,reject)=>{
 const events=new EventSource('./events')
 const finish=(err,result)=>{events.close();clearTimeout(timer);if(err)reject(new Error(err));else resolve(result)}
 const timer=setTimeout(()=>finish('RPC timeout'),6000)
 events.addEventListener('hello',async e=>{
  const res=await fetch('./rpc?c='+encodeURIComponent(e.data),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:101,method,params})})
  if(!res.ok) finish('RPC failed '+res.status)
 })
 events.onmessage=e=>{const m=JSON.parse(e.data); if(m.id===101)finish(m.error,m.result)}
}),{method,params})

export async function capture({page,context,app,still,shot}) {
  const errors = [], rows = [], checks = {}
  const watch = p => {
    p.on('pageerror', e => errors.push(e.message))
    p.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  }
  watch(page)
  context.on('page', watch)
  const db = new DatabaseSync(app.data + '/tucano.db')
  const all = (sql,...args) => db.prepare(sql).all(...args)
  const one = (sql,...args) => db.prepare(sql).get(...args)
  const state = id => ({
    conversation: one('SELECT id,summary,summary_at,summary_until,cleared_at FROM conversations WHERE id=?',id),
    messages: all('SELECT id,text,at FROM messages WHERE conversation_id=? ORDER BY id',id),
    receipts: all('SELECT * FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE conversation_id=?) ORDER BY id',id),
    sessions: all('SELECT key FROM kept_sessions').filter(r => r.key.split(':')[1] === id).length
  })
  // The core owns a connection-local TEMP VIEW. Read through its public pagination API.
  const visible = async id => (await rpc(page,'olderMessages',{conversationId:id,before:Date.now()+60000})).messages.length
  const check = (name,detail) => { checks[name] = { status:'passed', detail } }
  const button = (name,p=page) => p.getByRole('button',{name,exact:true})
  const nav = (name,p=page) => p.locator('.sidebar').getByRole('button',{name,exact:typeof name === 'string'}).first()
  const menu = (name,p=page) => p.getByRole('menuitem',{name,exact:true})
  const clear = 'Clear history'
  const box = page.locator('textarea:visible').first()
  const divider = page.locator('.history-cut')
  const messages = page.locator('article.msg')
  const probeRows = () => readFileSync(probe,'utf8').trim().split('\n').map(x=>JSON.parse(x))
  const send = async text => {
    const before = await page.getByTitle('See receipt',{exact:true}).count()
    await box.fill(text)
    await box.press('Enter')
    await page.getByTitle('See receipt',{exact:true}).nth(before).waitFor({state:'attached',timeout:15000})
    await still()
    await page.getByText(text,{exact:true}).first().waitFor()
  }
  const frame = async (name,control,note) => {
    await still()
    await control.waitFor({state:'visible'})
    await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
    const view = await page.evaluate(()=>[innerWidth,innerHeight,devicePixelRatio])
    assert.deepEqual(view,[1440,900,1])
    const measured = await control.evaluate(el=>{
      const {x,y,width,height} = el.getBoundingClientRect()
      const {display,visibility,opacity} = getComputedStyle(el)
      return {x,y,width,height,display,visibility,opacity,
        uncovered:el.contains(document.elementFromPoint(x+width/2,y+height/2))}
    })
    assert.ok(measured.width>0 && measured.height>0 && measured.x>=0 && measured.y>=0 &&
      measured.x+measured.width<=1440 && measured.y+measured.height<=900 &&
      measured.display!=='none' && measured.visibility==='visible' && +measured.opacity>0 && measured.uncovered,name)
    assert.deepEqual(errors,[])
    const path = await shot(name)
    const png = readFileSync(path)
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1440,900])
    rows.push({frame:'frames/'+name+'.png',note,measured})
  }
  const right = async loc => { await loc.click({button:'right'}); await menu(clear).waitFor() }
  const open = async loc => { await loc.click(); await still(); await box.waitFor() }
  const active = async loc => {
    assert.ok(await loc.isVisible())
    assert.match(await loc.getAttribute('class'),/is-active/)
    const id = await loc.getAttribute('data-drop-chat')
    assert.ok(id)
    return id
  }
  const confirm = async () => {
    await button(clear).click()
    await divider.waitFor()
    await still()
    assert.match(await divider.innerText(),/^History cleared · .+/)
    assert.equal(await messages.count(),0)
  }
  const verifyCut = async (id,old) => {
    const now = state(id)
    assert.ok(old.messages.length>=2 && old.receipts.length>=1)
    assert.deepEqual(now.messages,old.messages)
    assert.deepEqual(now.receipts,old.receipts)
    assert.equal(now.conversation.id,id)
    assert.ok(now.conversation.cleared_at>0)
    assert.equal(now.conversation.summary,null)
    assert.equal(now.conversation.summary_at,null)
    assert.equal(now.conversation.summary_until,now.conversation.cleared_at)
    assert.equal(now.sessions,0)
    assert.equal(await visible(id),0)
  }
  const lia = nav(/Lia.*Engineering/), theo = nav(/Theo.*Data/), channel = nav('engineering')
  await open(theo)
  await send(other)
  const b = await active(theo), b0 = state(b)
  await open(lia)
  await send(first)
  await send(second)
  const a = await active(lia)
  assert.notEqual(a,b)
  const at = one('SELECT min(at) AS at FROM messages WHERE conversation_id=?',a).at
  // The demo is too short to trigger automatic summarization. Seed only the summary.
  db.prepare('UPDATE conversations SET summary=?,summary_at=?,summary_until=? WHERE id=?').run(summary,at,at,a)
  const a0 = state(a)
  assert.equal(a0.conversation.summary,summary)
  assert.equal(await messages.count(),4)
  await right(lia)
  await frame('01-before',menu(clear),'Lia DM with two exchanges and the history action.')
  await menu(clear).click()
  await page.getByText('Clear the history of Lia?',{exact:true}).waitFor()
  await frame('02-confirm',button(clear),'The confirmation explains what stops and what is retained.')
  await button('Cancel').click()
  await still()
  assert.deepEqual(state(a),a0)
  assert.equal(await messages.count(),4)
  assert.equal(await active(lia),a)
  assert.equal(await divider.count(),0)
  check('cancel','Same four messages, receipts, summary, marker and DM after Cancel.')
  await right(lia)
  await menu(clear).click()
  await confirm()
  await verifyCut(a,a0)
  assert.equal(await active(lia),a)
  assert.deepEqual(state(b),b0)
  await frame('03-cleared',divider,'Same DM in the sidebar, with a dated divider and no old messages.')
  await page.reload()
  await lia.waitFor()
  await open(lia)
  await divider.waitFor()
  assert.equal(await messages.count(),0)
  assert.equal(await active(lia),a)
  await verifyCut(a,a0)
  for (const old of [first,second]) assert.equal(await page.getByText(old,{exact:true}).count(),0)
  check('reload','Same active sidebar DM identifier and zero old messages after reload and reopen.')
  check('storage',{messages:a0.messages.length,receipts:a0.receipts.length,seededSummaryCleared:true,
    summaryCursorAtCut:true,storedSessionsBefore:a0.sessions,storedSessionsAfter:state(a).sessions})
  checks.liveSessionEviction={status:'not checked',detail:'The default fake engine does not keep sessions.'}
  const turns = probeRows()
  assert.ok(turns.some(t=>t[0]) && turns.some(t=>t[1]),'Observe the initial prompts')
  await send(later)
  const next = probeRows().slice(turns.length).filter(t=>t[3])
  assert.ok(next.length>0,'Observe the new request at fake engine entry')
  assert.ok(next.every(t=>!t[0]&&!t[1]&&!t[2]))
  check('context','Observed the new request at fake engine entry without either earlier request or the seeded summary.')
  assert.equal(await active(lia),a)
  assert.equal(await messages.count(),2)
  assert.equal(await visible(a),2)
  assert.deepEqual(state(b),b0)
  const a1 = state(a)
  await frame('04-next-message',divider,'First new request and fake reply below the divider.')
  await open(theo)
  assert.equal(await active(theo),b)
  await page.getByText(other,{exact:true}).waitFor()
  await box.fill('/new')
  const option = page.getByRole('option',{name:/\/new.*Clear history/})
  await frame('05-new-command',option,'The command is offered in a second DM with existing messages.')
  const calls = []
  page.on('request',r=>{if (new URL(r.url()).pathname==='/rpc') calls.push(r.postDataJSON().method)})
  const beforeCommand = probeRows().length
  await box.press('Enter')
  await page.getByText('Clear the history of Theo?',{exact:true}).waitFor()
  await confirm()
  assert.equal(await active(theo),b)
  await verifyCut(b,b0)
  assert.ok(calls.includes('clearConversation') && !calls.includes('sendMessage'))
  assert.equal(probeRows().length,beforeCommand)
  assert.equal(one("SELECT count(*) n FROM messages WHERE text='/new'").n,0)
  assert.deepEqual(state(a),a1)
  check('command','Clear RPC only, no send RPC, no stored /new message or new fake turn.')
  check('isolation','The other DM retained its identifier, messages, receipts and summary state across each clear.')
  await frame('06-new-cleared',divider,'Theo DM after confirming /new.')
  await open(channel)
  await send('Please review the onboarding checklist.')
  await right(channel)
  await frame('08-channel-menu',menu(clear),'The owner can clear an open channel.')
  await menu('Channel settings…').click()
  await frame('09-channel-settings',button(clear),'Channel settings in Complete mode.')
  await button('Cancel').click()
  await nav(/Tuca routes/).click()
  await frame('10-tuca',page.locator('.onb-tc__head').getByText(clear,{exact:true}),'Tuca offers Clear history separately from New conversation.')
  await button('Close').first().click()
  await button('Settings').first().click()
  await page.getByRole('radio',{name:'Simple',exact:true}).click()
  await still()
  await page.getByRole('button',{name:/Lia.*Engineering/}).first().click()
  await page.getByText(later,{exact:true}).first().waitFor()
  await frame('11-simple-dm',button(clear),'Simple mode, Lia DM after the first new reply.')
  await button('Conversations').click()
  await page.getByText('engineering',{exact:true}).first().click()
  await frame('12-simple-group',button(clear),'Simple mode, group sidebar.')
  await button('Group settings').click()
  await frame('13-simple-settings',page.locator('.lv-sheet__box').getByText(clear,{exact:true}),'Simple mode, group settings.')
  check('entryPoints','Measured visible, unobstructed controls in both modes, including the Tuca header.')
  await button('Not now').click()
  await rpc(page,'updateSettings',{patch:{viewMode:'completo'}})
  await page.reload()
  await open(channel)
  const invited = await rpc(page,'createInvite',{name:'Casey',role:'member',about:'Design'})
  const guest = await app.browser.newPage({locale:'en-US',viewport:{width:1440,height:900}})
  watch(guest)
  guest.setDefaultTimeout(8000)
  await guest.goto(app.url+'/?invite='+encodeURIComponent(invited.code))
  await button('Join the team',guest).click()
  const theirChannel = nav('engineering',guest)
  await theirChannel.click()
  await theirChannel.click({button:'right'})
  await guest.getByRole('menuitem').first().waitFor()
  assert.equal(await menu(clear,guest).count(),0)
  await guest.keyboard.press('Escape')
  await guest.locator('textarea:visible').first().fill('/new')
  await guest.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
  assert.equal(await guest.getByRole('option',{name:/Clear history/}).count(),0)
  check('channelPermissions','Same open channel, owner sees Clear history. Separate member browser context has neither menu item nor command suggestion.')
  await guest.close()
  await page.locator('article.msg').first().hover()
  await page.getByTitle('Reply in thread',{exact:true}).first().click()
  const draft = page.getByPlaceholder('Reply in thread…',{exact:true})
  await draft.fill('Can we add one more example?')
  const tab = await context.newPage()
  tab.setDefaultTimeout(8000)
  await tab.goto(app.url)
  const target = nav('engineering',tab)
  await target.click()
  await target.click({button:'right'})
  await menu(clear,tab).click()
  await button(clear,tab).click()
  await divider.waitFor()
  await still()
  if (await draft.isVisible()) {
    await draft.press('Enter')
    await page.getByText(/This thread’s history was cleared/).waitFor()
    assert.equal(await draft.inputValue(),'Can we add one more example?')
    await frame('07-thread-refused',draft,'Rejected reply with draft still present.')
    check('thread','Rejected submission kept the draft.')
  } else {
    checks.thread = {status:'not checked',detail:'The thread closed on the live update from the other tab before submission. No artificial network delay.'}
  }
  await tab.close()
  await still()
  assert.deepEqual(errors,[])
  check('console','No console or page errors on the owner, other tab or member page.')
  db.close()
  const report = {head,story:'clear-history',driver:'scripts/ui.mjs',at:new Date().toISOString(),
    environment:{image,os:readFileSync('/etc/os-release','utf8').match(/PRETTY_NAME="([^"]+)"/)[1],
      arch:process.arch,node:process.version,chromium:app.browser.version(),playwright:JSON.parse(readFileSync('node_modules/playwright/package.json')).version,
      locale:'en-US',theme:'default',engines:'fake',telemetry:'off',network:'loopback only',size:[1440,900]},
    notes:['Default fake replies are hard-coded in Portuguese even in an English UI.','The summary is a temporary fixture. Session count was checked without simulating a live session.'],
    checks,errors,rows}
  writeFileSync(dir+'/frames.json',JSON.stringify(report,null,2)+'\n')
  return {frames:rows.length,checks:Object.keys(checks).length,errors}
}
