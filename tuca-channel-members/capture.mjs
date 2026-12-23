// Run from the clean, freshly built Tucano worktree on the commit under review.
// node /path/to/capture.mjs /new/directory/for/evidence
// Server mode in headless Chrome, a temporary database and fake engines: the message that makes the
// Tuca call propose_channel_members is the fake engine's own way of calling a tool.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert(process.argv[2], 'Supply a new output folder outside the checkout')
const out = resolve(process.argv[2])
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const head = git('rev-parse', 'HEAD')
const clean = () => assert.equal(git('status', '--porcelain'), '', 'Use a clean worktree')
clean()
const { chromium } = createRequire(resolve('package.json'))('playwright')
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const serverPath = resolve('out/main/server.js')
const manifest = {
  story: 'tuca-channel-members', head, dirty: false, at: new Date().toISOString(),
  node: process.version, fixture: 'temporary data, fake engines, no seed, en-US, owner',
  serverSha256: sha256(serverPath), scriptSha256: sha256(process.argv[1]),
  viewport: { width: 1180, height: 820 }, rows: []
}
mkdirSync(out)
const tmp = mkdtempSync(join(tmpdir(), 'members-proof-'))
const home = join(tmp, 'home')
mkdirSync(home)
const host = '127.0.0.1'
const listeners = []
const token = randomBytes(24).toString('base64url')
let server, browser
try {
  for (let i = 0; i < 4; ++i) {
    const listener = createServer().listen(0, host)
    listeners.push(listener)
    await once(listener, 'listening')
  }
  const [port, webhook, gitPort, mcp] = listeners.map((s) => String(s.address().port))
  const origin = 'http://' + host + ':' + port
  await Promise.all(listeners.map((s) => new Promise((ok) => s.close(ok))))
  const env = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: home, TMPDIR: tmp, DO_NOT_TRACK: '1' }
  server = spawn(process.execPath, [serverPath], {
    env: {
      ...env, TUCANO_FAKE_ENGINES: '1', TUCANO_SEED: '0', TUCANO_DATA: join(tmp, 'data'),
      TUCANO_LOCALE: 'en-US', TUCANO_HOST: host, TUCANO_TOKEN: token,
      TUCANO_PORT: port, TUCANO_WEBHOOK_PORT: webhook, TUCANO_GIT_PORT: gitPort, TUCANO_MCP_PORT: mcp
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let ready = false
  for (const ch of [server.stdout, server.stderr]) ch.on('data', (b) => { if (String(b).includes('Tucano server:')) ready = true })
  for (let i = 0; i < 600 && !ready && server.exitCode === null; i++) await delay(100)
  assert(ready, 'Tucano server failed to start')
  browser = await chromium.launch({ channel: 'chrome', headless: true, env })
  manifest.chrome = browser.version()
  const ctx = await browser.newContext({ locale: 'en-US', viewport: manifest.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light' })
  await ctx.route('**/*', (route) => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()))
  await ctx.addCookies([{ name: 'tucano', value: token, url: origin, httpOnly: true, sameSite: 'Lax' }])

  // A second page only to set the workspace up and to read it back, over the same RPC the app uses.
  let admin
  const connect = async () => {
  await admin?.close()
  admin = await ctx.newPage()
  await admin.goto(origin + '/tucano-web.js')
  await admin.addScriptTag({ url: origin + '/tucano-web.js' })
  await admin.evaluate(() => new Promise((ok) => {
    let seq = 0
    const waiting = new Map()
    addEventListener('message', (e) => {
      if (e.data !== 'core:port') return
      const line = e.ports[0]
      line.onmessage = ({ data }) => {
        const w = waiting.get(data.id)
        if (!w) return
        waiting.delete(data.id)
        data.error || data.transport ? w.no(new Error(data.error ?? data.transport)) : w.yes(data.result)
      }
      window.rpc = (method, params) => new Promise((yes, no) => {
        const id = ++seq
        waiting.set(id, { yes, no })
        line.postMessage({ id, method, params })
      })
      ok()
    })
    window.tucano.connect()
  }))
  }
  await connect()
  const rpc = async (method, params) => {
    const call = () => admin.evaluate(([m, p]) => window.rpc(m, p), [method, params])
    return call().catch(async (e) => {
      if (!String(e).includes('410')) throw e
      await connect()
      return call()
    })
  }
  const snap = () => rpc('snapshot')

  await rpc('setMyName', { name: 'Alex' })
  await rpc('updateSettings', { patch: { onboarding: { done: true }, tucaApplyNow: false } })
  const ids = {}
  for (const [name, role, color] of [['Nora', 'Health data', 'green'], ['Max', 'Content', 'violet'], ['Otis', 'Operations', 'amber']]) {
    const agent = { id: randomUUID(), name, handle: name.toLowerCase(), role, color, instructions: `You are ${name}.`, modelId: 'sonnet', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'auto', computer: false, archived: false }
    await rpc('saveAgent', { agent, channelIds: [] })
    ids[name] = (await snap()).agents.find((a) => a.name === name).id
  }
  for (const [name, members] of [['wellness', ['Nora']], ['general', ['Max']], ['random', ['Max', 'Otis']]]) {
    ids['#' + name] = await rpc('createChannel', { name, agentIds: members.map((m) => ids[m]) })
  }
  const tuca = (await rpc('ensureTuca', {})).conversationId
  const membersOf = async () => {
    const s = await snap()
    return Object.fromEntries(['wellness', 'general', 'random'].map((n) => {
      const c = s.conversations.find((c) => c.id === ids['#' + n])
      return [n, c.members.map((id) => s.agents.find((a) => a.id === id).name).sort()]
    }))
  }

  const page = await ctx.newPage()
  page.setDefaultTimeout(30000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' })
  await page.getByText('Tuca', { exact: true }).first().click()

  const cards = page.locator('.draft-card')
  const saved = async (part, expected, target) => {
    await target.waitFor({ state: 'visible' })
    await target.scrollIntoViewIfNeeded()
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(1, 1)
    await delay(600)
    const members = await membersOf()
    assert.deepEqual(members, expected, part)
    const frame = part + '.png'
    await page.screenshot({ path: join(out, frame), animations: 'disabled' })
    manifest.rows.push({ frame, sha256: sha256(join(out, frame)), members, card: (await target.innerText()).split('\n').filter(Boolean) })
  }
  const say = async (channels) => {
    const sent = await rpc('sendMessage', { conversationId: tuca, text: `call propose_channel_members with ${JSON.stringify({ channels })}` })
    return sent
  }
  const before = { wellness: ['Nora'], general: ['Max'], random: ['Max', 'Otis'] }
  const after = { wellness: ['Nora'], general: ['Max', 'Nora'], random: ['Otis'] }

  await say([{ channel: 'general', add: ['nora'] }, { channel: 'random', remove: ['max'] }])
  const card = cards.filter({ hasText: 'Change who is in channels' }).first()
  await card.getByRole('button', { name: 'Apply', exact: true }).waitFor()
  await page.getByText(/Worked for/).first().waitFor()
  await saved('01-proposed', before, card)
  await card.getByRole('button', { name: 'Apply', exact: true }).click()
  await page.getByRole('button', { name: 'Undo', exact: true }).waitFor()
  await saved('02-applied', after, page.locator('.draft-card').last())
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByText('undone', { exact: true }).first().waitFor()
  await saved('03-undone', before, page.locator('.draft-card').last())

  // Leve, applying right away: the receipt, then an Undo refused because Nora was taken out by hand.
  await rpc('updateSettings', { patch: { viewMode: 'leve', tucaApplyNow: null } })
  await delay(2000)
  // Leve lists the talk with the Tuca under "Requests": open it before going on.
  await page.getByText(/^Call propose/).last().click()
  await say([{ channel: 'general', add: ['nora'] }, { channel: 'random', remove: ['max'] }])
  const receipt = page.locator('.lva').last()
  await receipt.getByRole('button', { name: 'Undo', exact: true }).waitFor()
  await delay(1500)
  await saved('04-leve-applied', after, receipt)
  await rpc('setChannelMembers', { id: ids['#general'], agentIds: [ids['Max']] })
  const byHand = { wellness: ['Nora'], general: ['Max'], random: ['Otis'] }
  assert.deepEqual(await membersOf(), byHand)
  await receipt.getByRole('button', { name: 'Undo', exact: true }).click()
  const refused = receipt.locator('.lva__error')
  await refused.waitFor()
  assert.match(await refused.innerText(), /#general/)
  await saved('05-leve-undo-refused', byHand, receipt)

  assert.deepEqual(errors, [])
  clean()
  assert.equal(git('rev-parse', 'HEAD'), head)
  manifest.pageErrors = errors.length
  writeFileSync(join(out, 'frames.json'), JSON.stringify(manifest, null, 2) + '\n')
  console.log(head, manifest.rows.map((r) => [r.frame, r.members, r.card]))
} finally {
  for (const s of listeners) if (s.listening) s.close()
  await browser?.close()
  if (server && server.exitCode === null && server.signalCode === null) {
    const done = once(server, 'exit')
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 4500)
    await done
    clearTimeout(timer)
  }
  rmSync(tmp, { recursive: true, force: true })
}
