// Run from the clean, freshly built Tucano worktree on the commit under review.
// node /path/to/capture.mjs /new/directory/for/evidence
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

assert(process.argv[2], 'Supply a new output folder outside the checkout')
const out = resolve(process.argv[2])
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const head = git('rev-parse', 'HEAD')
const clean = () => assert.equal(git('status', '--porcelain'), '', 'Use a clean worktree')
clean()
const { chromium } = createRequire(resolve('package.json'))('playwright')
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const serverPath = resolve('out/main/server.js')
const manifest = {
  story: 'bulk-archive-skills', head, dirty: false, at: new Date().toISOString(),
  node: process.version, fixture: 'temporary SQLite, fake engines, en-US, owner',
  serverSha256: sha256(serverPath), scriptSha256: sha256(process.argv[1]),
  viewport: { width: 1180, height: 820 }, rows: []
}
mkdirSync(out)
const tmp = mkdtempSync(join(tmpdir(), 'skills-proof-'))
const data = join(tmp, 'data')
const home = join(tmp, 'home')
mkdirSync(home)
const host = '127.0.0.1'
const listeners = []
const token = randomBytes(24).toString('base64url')
let server, browser, db
try {
  for (let i = 0; i < 4; ++i) {
    const listener = createServer().listen(0, host)
    listeners.push(listener)
    await once(listener, 'listening')
  }
  const [port, webhook, gitPort, mcp] = listeners.map(s => String(s.address().port))
  const origin = 'http://' + host + ':' + port
  await Promise.all(listeners.map(s => new Promise(ok => s.close(ok))))
  const env = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: home, TMPDIR: tmp, DO_NOT_TRACK: '1' }
  server = spawn(process.execPath, [serverPath], {
    env: {
      ...env, TUCANO_FAKE_ENGINES: '1', TUCANO_SEED: '1', TUCANO_DATA: data,
      TUCANO_LOCALE: 'en-US', TUCANO_HOST: host, TUCANO_TOKEN: token,
      TUCANO_PORT: port, TUCANO_WEBHOOK_PORT: webhook, TUCANO_GIT_PORT: gitPort, TUCANO_MCP_PORT: mcp
    }, stdio: ['ignore', 'pipe', 'pipe']
  })
  let ready = false
  for (const ch of [server.stdout, server.stderr]) ch.on('data', b => { if (String(b).includes('Tucano server:')) ready = true })
  for (let i = 0; i < 300 && !ready && server.exitCode === null; i++) await delay(100)
  assert(ready, 'Tucano server failed to start')
  browser = await chromium.launch({ channel: 'chrome', headless: true, env })
  manifest.chrome = browser.version()
  const ctx = await browser.newContext({
    locale: 'en-US', viewport: manifest.viewport, deviceScaleFactor: 1,
    reducedMotion: 'reduce', colorScheme: 'light'
  })
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await ctx.addCookies([{ name: 'tucano', value: token, url: origin, httpOnly: true, sameSite: 'Lax' }])
  const page = await ctx.newPage()
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const button = (name, where = page) => where.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const waitRows = n => page.waitForFunction(n => document.querySelectorAll('.skill-row strong').length === n, n)
  await page.goto(origin + '/#/skills', { waitUntil: 'domcontentloaded' })
  await dialog.locator('input').fill('Alex')
  await button('Save', dialog).click()
  await dialog.waitFor({ state: 'hidden' })
  await button('New skill').waitFor()
  db = new DatabaseSync(join(data, 'tucano.db'), { readOnly: true })
  const entries = [
    ['check-invoices', 'Check totals and payment terms before sending an invoice.'],
    ['draft-release-notes', 'Summarize changes for the next release.'],
    ['review-copy', 'Review wording and tone before publishing.'],
    ['summarize-meetings', 'Turn meeting notes into decisions and action items.']
  ]
  for (const [i, [name, desc]] of entries.entries()) {
    await button('New skill').click()
    await dialog.locator('.grid2 input').nth(0).fill(name)
    await dialog.locator('.grid2 input').nth(1).fill(desc)
    await dialog.locator('textarea').fill(desc)
    await button('Create skill', dialog).click()
    await dialog.waitFor({ state: 'hidden' })
    await waitRows(i + 1)
  }
  const excluded = db.prepare("SELECT * FROM skills WHERE name='draft-release-notes'")
  const original = excluded.get()
  assert(original)
  const states = db.prepare('SELECT name, state FROM skills ORDER BY name')
  const initial = states.all()
  const all = page.getByRole('checkbox', { name: 'Select all visible skills' })
  const saved = async (part, active, archived, selected, modal = false) => {
    await waitRows(active)
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(810, 113)
    await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok()))))
    const target = modal ? dialog : page.locator('.skill-selection')
    await target.waitFor({ state: 'visible' })
    const visible = await target.evaluate(el => {
      const style = getComputedStyle(el)
      const { x, y, width, height } = el.getBoundingClientRect()
      return { x, y, width, height, visibility: style.visibility, opacity: Number(style.opacity), display: style.display }
    })
    assert(visible.width > 0 && visible.height > 0 && visible.visibility === 'visible' && visible.opacity > 0 && visible.display !== 'none')
    const names = await page.locator('.skill-row strong').allTextContents()
    const checked = await page.locator('.skill-row:has(input:checked) strong').allTextContents()
    const rows = states.all()
    const list = state => rows.filter(s => s.state === state).map(s => s.name)
    assert.equal(list('active').length, active)
    assert.equal(list('archived').length, archived)
    assert.deepEqual(names.sort(), list('active'))
    assert.equal(checked.length, selected)
    assert(!checked.includes(original.name))
    assert.deepEqual(excluded.get(), original)
    assert.equal(await dialog.isVisible(), modal)
    const frame = part + '.png'
    await page.screenshot({ path: join(out, frame), animations: 'disabled' })
    manifest.rows.push({
      frame, sha256: sha256(join(out, frame)), visible, dialog: modal, selected: checked,
      active: names, archived: list('archived'), excludedRowUnchanged: true
    })
  }
  await all.focus()
  await page.keyboard.press('Space')
  await page.getByText('4 selected', { exact: true }).waitFor()
  await page.getByRole('checkbox', { name: /draft-release-notes/ }).uncheck()
  await page.getByText('3 selected', { exact: true }).waitFor()
  assert(await all.evaluate(el => el.indeterminate))
  await saved('01-selection', 4, 0, 3)
  await button('Archive selected').click()
  await page.getByRole('dialog', { name: 'Archive 3 skills?' }).waitFor()
  await saved('02-confirm', 4, 0, 3, true)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('3 selected', { exact: true }).waitFor()
  await saved('03-cancel', 4, 0, 3)
  assert.deepEqual(states.all(), initial)
  await button('Archive selected').click()
  await button('Archive selected', dialog).click()
  await waitRows(1)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitRows(1)
  await page.getByRole('button', { name: /Archived \(3\)/i }).click()
  await page.locator('.skill-line--off').first().waitFor()
  await saved('04-reload', 1, 3, 0)
  assert.deepEqual(manifest.rows[3].archived, [...manifest.rows[0].selected].sort())
  await button('Reactivate', page.locator('.skill-line--off').first()).click()
  await waitRows(2)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await waitRows(2)
  await page.getByRole('button', { name: /Archived \(2\)/i }).click()
  await saved('05-reactivate', 2, 2, 0)
  assert.deepEqual(errors, [])
  clean()
  assert.equal(git('rev-parse', 'HEAD'), head)
  manifest.pageErrors = errors.length
  writeFileSync(join(out, 'frames.json'), JSON.stringify(manifest, null, 2) + '\n')
  console.log(head, manifest.rows.map(r => [r.frame, r.active.length, r.archived.length, r.selected.length]))
} finally {
  for (const s of listeners) if (s.listening) s.close()
  db?.close()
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
