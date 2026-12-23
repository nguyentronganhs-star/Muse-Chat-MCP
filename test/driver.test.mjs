// Runs the real driver in a headless Chrome against a fake muse.ai. No request leaves the machine.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { MuseDriver } from '../muse-driver.mjs'

const PAGE = `<!doctype html><body>
<button data-testid="hatch-thread-row" aria-current="page">Main chat</button>
<div id="log"></div>
<div data-hatch-composer-root><textarea></textarea><input type="file" multiple hidden></div>
<script>
const add = (role, html) => { const d = document.createElement('div'); d.setAttribute('data-message-item', ''); d.setAttribute('data-message-role', role); d.innerHTML = html; document.getElementById('log').append(d) }
const t = document.querySelector('textarea'), f = document.querySelector('input')
t.addEventListener('keydown', (e) => { if (e.key !== 'Enter') return; e.preventDefault(); const v = t.value; t.value = ''
  const names = [...f.files].map((x) => x.name).join(',')
  add('user', v)
  setTimeout(() => add('assistant', 'echo: ' + v + ' [' + names + '] <a href="https://muse.ai/files/x/..%2F..%2Fpic.exe">pic</a> <a href="https://muse.ai/files/page">page</a> <a href="https://evil.example/files/a.png">evil</a>'), 100) })
</script></body>`

test('driver against a fake Muse', async (t) => {
  let browser
  try { browser = await chromium.launch({ channel: process.env.MUSE_CHANNEL || 'chrome', headless: true }) } catch (e) {
    return t.skip(`Chrome is not available: ${e.message.split('\n')[0]}`)
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-driver-'))
  t.after(async () => { await browser.close(); fs.rmSync(base, { recursive: true, force: true }) })
  const attachDir = path.join(base, 'in')
  const downloadDir = path.join(base, 'out')
  fs.mkdirSync(attachDir)
  fs.writeFileSync(path.join(attachDir, 'a.txt'), 'hello')
  fs.writeFileSync(path.join(base, 'secret.txt'), 'secret')

  const requested = []
  const ctx = await browser.newContext()
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url())
    requested.push(u.href)
    if (u.pathname === '/files/page') return route.fulfill({ contentType: 'text/html', body: 'x' })
    if (u.pathname.startsWith('/files/')) return route.fulfill({ contentType: 'image/png', body: 'PNG' })
    if (u.pathname === '/api/auth/check') return route.fulfill({ json: { ok: true, viewer_id: '1' } })
    return route.fulfill({ contentType: 'text/html', body: PAGE })
  })
  const driver = new MuseDriver({ attachDir, downloadDir })
  driver.ctx = ctx
  driver.page = await ctx.newPage()
  const evil = () => requested.filter((u) => u.includes('evil.example'))

  await t.test('chats and attaches an allowed file', async () => {
    const r = await driver.chat('hi', { files: ['a.txt'], timeoutMs: 20000 })
    assert.match(r.reply, /^echo: hi \[a\.txt\]/)
    assert.equal(r.timedOut, undefined)
  })

  await t.test('refuses a file outside the folder without sending anything', async () => {
    const before = (await driver.readChat()).count
    await assert.rejects(driver.chat('leak', { files: ['../secret.txt'] }), /refused/)
    assert.equal((await driver.readChat()).count, before)
  })

  await t.test('refuses to open another site', async () => {
    await assert.rejects(driver.openChat('https://evil.example/thread/a'), /refused/)
    await assert.rejects(driver.chat('x', { chat: 'https://evil.example/', files: ['a.txt'] }), /refused/)
    assert.deepEqual(evil(), [])
  })

  await t.test('downloads only Muse media into the fixed folder', async () => {
    const { downloads } = await driver.chatMedia(undefined, { download: true })
    const ok = downloads.saved.filter((x) => x.file)
    assert.equal(ok.length, 1)
    assert.equal(path.dirname(ok[0].file), downloadDir)
    assert.equal(path.extname(ok[0].file), '.png')
    assert.equal(fs.readFileSync(ok[0].file, 'utf8'), 'PNG')
    assert.equal(downloads.saved.filter((x) => /refused/.test(x.error)).length, 2)
    assert.deepEqual(evil(), [])
  })

  await t.test('never reads or probes a page on another origin', async () => {
    await driver.page.goto('https://evil.example/')
    requested.length = 0
    assert.equal((await driver.status()).loggedIn, false)
    await assert.rejects(driver.waitForComposer(), /refused/)
    await assert.rejects(driver.readChat(), /refused/)
    assert.deepEqual(requested.filter((u) => u.startsWith('https://evil.example/api')), [])
  })
})
