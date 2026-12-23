/**
 * muse-driver.mjs
 * ------------------------------------------------------------------
 * Browser driver for Meta Muse (https://muse.ai) — the "Hatch" agent VM.
 *
 * WHY THIS EXISTS
 *   Muse chat is NOT a REST/SSE API. It is an RPC gateway over an
 *   *encrypted* WebSocket ("noise" transport: X25519 + HKDF + AES-GCM),
 *   with Ed25519-signed auth_token/notary_token in the WS URL. See
 *   https://hatch.metaaivm.com/v1/noise and methods like chat.stream.
 *
 *   Rather than reimplementing the Noise handshake (phase 2), this driver
 *   drives the REAL client in a real Chrome so the app performs all crypto
 *   itself. It then reads the rendered assistant reply from the DOM.
 *
 * SELECTORS (harvested from the captured client JS / HAR)
 *   composer root : [data-hatch-composer-root]
 *   editor        : [data-lexical-editor="true"]   (Lexical contenteditable)
 *   send          : Enter key (analytics event "composer_enter_key")
 *   streaming     : [data-testid="hatch-composer-stop-button"]
 *   messages      : [data-message-item] (data-message-role = user|assistant)
 *   error         : [data-testid="assistant-response-error-notice"]
 *   auth check    : POST /api/auth/check  -> { ok, viewer_id, access_token }
 * ------------------------------------------------------------------
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  APP_URL, MAX_DOWNLOAD_BYTES, isMuseMediaUrl, isMuseUrl, mediaExtension,
  resolveAttachments, resolveThreadUrl, safeMediaName,
} from './security.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const SELECTORS = {
  composerRoot: '[data-hatch-composer-root]',
  editor: '[data-lexical-editor="true"], [data-hatch-composer-root] textarea, [data-hatch-composer-prehydration-input], [data-hatch-composer-root] [contenteditable="true"]',
  stopButton: '[data-testid="hatch-composer-stop-button"]',
  actionSlot: '[data-hatch-composer-action-slot]',
  fileInput: '[data-hatch-composer-root] input[type="file"]',
  attachButton: '[data-hatch-composer-root] button[aria-label="Attach file"]',
  message: '[data-message-item]',
  threadRow: '[data-testid="hatch-thread-row"]',
  assistant: '[data-message-item][data-message-role="assistant"]',
  user: '[data-message-item][data-message-role="user"]',
  errorNotice: '[data-testid="assistant-response-error-notice"]',
  approvalStack: '[data-hatch-composer-approval-stack]',
}

const PROFILE_DIR =
  process.env.MUSE_PROFILE_DIR || path.join(__dirname, '.muse-profile')
const HEADLESS = process.env.MUSE_HEADLESS === '1'
const CHANNEL = process.env.MUSE_CHANNEL || 'chrome'
const LAUNCH_TIMEOUT = Number(process.env.MUSE_LAUNCH_TIMEOUT_MS || 60000)
const ATTACH_DIR = process.env.MUSE_ATTACH_DIR || ''
const DOWNLOAD_DIR = process.env.MUSE_DOWNLOAD_DIR || path.join(__dirname, 'downloads')

/**
 * Chrome launch options. Playwright's defaults are kept on purpose: the browser
 * identifies itself as automated, and this project does not try to hide that.
 */
export const launchOptions = () => ({
  channel: CHANNEL,
  headless: HEADLESS,
  viewport: { width: 1366, height: 900 },
  acceptDownloads: false,
  args: ['--no-first-run', '--no-default-browser-check'],
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class MuseDriver {
  constructor({ attachDir = ATTACH_DIR, downloadDir = DOWNLOAD_DIR } = {}) {
    this.attachDir = attachDir
    this.downloadDir = downloadDir
    this.ctx = null
    this.page = null
    this.lastError = null
    this._queue = Promise.resolve()
  }

  /** Serialize browser actions (one window = one action at a time). */
  _serial(fn) {
    const run = this._queue.then(fn, fn)
    this._queue = run.then(() => {}, () => {})
    return run
  }

  isRunning() {
    return !!(this.ctx && this.page && !this.page.isClosed())
  }

  async launch() {
    if (this.isRunning()) return this.page
    const { chromium } = await import('playwright-core')

    try {
      this.ctx = await chromium.launchPersistentContext(PROFILE_DIR, launchOptions())
    } catch (e) {
      const msg = String((e && e.message) || e)
      if (!/singleton|lock|already running|already in use|existing browser session/i.test(msg)) throw e
      throw new Error(`The Muse Chrome profile (${PROFILE_DIR}) is in use. Close the Chrome window that uses it, then try again.`)
    }

    this.ctx.on('close', () => {
      this.ctx = null
      this.page = null
    })
    const pages = this.ctx.pages()
    this.page = pages.find((p) => isMuseUrl(p.url())) || pages[0] || (await this.ctx.newPage())
    this.page.setDefaultTimeout(LAUNCH_TIMEOUT)
    await this.gotoApp()
    return this.page
  }

  async gotoApp() {
    const p = await this.requirePage()
    if (!isMuseUrl(p.url())) {
      await p.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT })
    }
    return p
  }

  async requirePage() {
    if (!this.isRunning()) await this.launch()
    return this.page
  }

  /** Throw unless the page is on muse.ai. Checked before every read, attach and keystroke. */
  assertOnMuse() {
    if (!this.isRunning() || !isMuseUrl(this.page.url())) {
      throw new Error('refused: the browser is not on https://muse.ai (you may need to sign in with muse_login)')
    }
  }

  /** Cookie-based auth probe performed from inside the page origin. */
  async checkAuth() {
    const p = await this.requirePage()
    // During sign-in the page is on a Meta login domain: never probe that origin.
    if (!isMuseUrl(p.url())) return { status: 0, ok: false }
    try {
      const r = await p.evaluate(async () => {
        try {
          const res = await fetch('/api/auth/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            credentials: 'same-origin',
          })
          const j = await res.json().catch(() => null)
          return { status: res.status, ok: !!(j && j.ok), viewerId: (j && j.viewer_id) || null }
        } catch (e) {
          return { status: 0, ok: false, error: String(e) }
        }
      })
      return r
    } catch (e) {
      return { status: 0, ok: false, error: String(e) }
    }
  }

  async hasComposer() {
    const p = await this.requirePage()
    try {
      await p.locator(SELECTORS.editor).first().waitFor({ state: 'visible', timeout: 8000 })
      return true
    } catch {
      return false
    }
  }

  async status() {
    const running = this.isRunning()
    const url = running ? this.page.url() : null
    if (!running) {
      return { browserRunning: false, url: null, loggedIn: false, composerReady: false, profileDir: PROFILE_DIR, headless: HEADLESS }
    }
    const auth = await this.checkAuth()
    const composerReady = await this.hasComposer()
    return {
      browserRunning: true,
      url,
      loggedIn: auth.ok,
      viewerId: auth.viewerId || null,
      composerReady,
      profileDir: PROFILE_DIR,
      headless: HEADLESS,
    }
  }

  /** Open the app and, if needed, wait for the user to complete Meta login. */
  async login(timeoutMs = 300000) {
    await this.gotoApp()
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!this.isRunning()) return { loggedIn: false, hint: 'The Chrome window was closed before sign-in finished.' }
      const auth = await this.checkAuth()
      if (auth.ok) return { loggedIn: true, viewerId: auth.viewerId || null }
      await sleep(2000)
    }
    return { loggedIn: false, hint: 'Complete the Meta sign-in in the opened Chrome window, then call muse_login again or muse_status.' }
  }

  async _newChat() {
    const p = await this.requirePage()
    await this.gotoApp()
    // Prefer the app's own "New side chat" control (reliable); fall back to the home composer.
    try {
      const btn = p.getByRole('button', { name: /new side chat/i })
      if (await btn.count()) {
        await btn.first().click({ timeout: 5000 })
        await sleep(1200)
        await this.waitForComposer()
        return { ok: true, url: p.url() }
      }
    } catch { /* fall through */ }
    await p.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT })
    await this.waitForComposer()
    return { ok: true, url: p.url() }
  }

  async newChat() {
    return this._serial(() => this._newChat())
  }

  async waitForComposer(timeoutMs = 90000) {
    const p = await this.requirePage()
    this.assertOnMuse()
    await p.locator(SELECTORS.editor).first().waitFor({ state: 'visible', timeout: timeoutMs })
    // wait until not busy (aria-busy on composer root)
    const root = p.locator(SELECTORS.composerRoot).first()
    try {
      await root.waitFor({ state: 'visible', timeout: 10000 })
      const start = Date.now()
      while (Date.now() - start < 15000) {
        const busy = await root.getAttribute('aria-busy')
        if (busy !== 'true') break
        await sleep(250)
      }
    } catch {
      /* composer root optional */
    }
  }

  async composerText() {
    const p = await this.requirePage()
    try {
      const el = p.locator(SELECTORS.editor).first()
      const tag = await el.evaluate((e) => e.tagName)
      if (tag === 'TEXTAREA' || tag === 'INPUT') return await el.inputValue()
      return await el.innerText()
    } catch {
      return ''
    }
  }

  /**
   * Send a prompt and wait for the assistant reply to finish streaming.
   * @returns {Promise<{reply:string, messages:string[], threadUrl:string, elapsedMs:number, error?:string, timedOut?:boolean, needsApproval?:boolean}>}
   */
  async _run(prompt, { timeoutMs = 240000, newThread = false, files, chat } = {}) {
    const hasFiles = Array.isArray(files) && files.length > 0
    if ((!prompt || !prompt.trim()) && !hasFiles) throw new Error('prompt is empty')
    // Validate first, so a refused file never leaves a half-written message behind.
    const attachments = resolveAttachments(files, this.attachDir)
    const p = await this.requirePage()
    if (newThread) await this._newChat()
    else if (chat !== undefined && chat !== null && chat !== '') await this._openChat(chat)
    else await this.gotoApp()
    await this.waitForComposer()

    // Clear any transient error notice.
    this.lastError = null

    // Attach images/videos/files (if any) before typing the prompt.
    if (attachments.length) {
      this.assertOnMuse()
      await p.locator(SELECTORS.fileInput).first().setInputFiles(attachments)
      await sleep(800) // let the app ingest + preview the attachment(s)
    }

    const before = await p.locator(SELECTORS.assistant).count()

    this.assertOnMuse()
    // Focus + fill the composer. insertText is O(1) for big prompts;
    // fall back to per-key typing if the editor ignores it.
    const editor = p.locator(SELECTORS.editor).first()
    await editor.click()
    await p.keyboard.press('Control+A').catch(() => {})
    await p.keyboard.press('Delete').catch(() => {})
    try { if (prompt) await p.keyboard.insertText(prompt) } catch { /* fall back below */ }
    await sleep(120)
    if (prompt && !(await this.composerText()).trim()) {
      await p.keyboard.type(prompt, { delay: 1 })
    }
    await sleep(150)

    this.assertOnMuse()
    const t0 = Date.now()
    await p.keyboard.press('Enter')

    // Confirm the message actually left the composer; else click the send action.
    let sent = false
    for (let i = 0; i < 10; i++) {
      await sleep(300)
      const txt = (await this.composerText()).trim()
      const stop = await p.locator(SELECTORS.stopButton).count()
      if (txt.length === 0 || stop > 0) { sent = true; break }
    }
    if (!sent) {
      const slot = p.locator(`${SELECTORS.actionSlot} button`).last()
      if (await slot.count()) { await slot.click({ timeout: 5000 }).catch(() => {}) }
      await p.keyboard.press('Control+Enter').catch(() => {})
    }

    // Wait for the reply to complete.
    const deadline = t0 + timeoutMs
    let started = false
    let lastText = ''
    let stableSince = Date.now()
    let timedOut = false

    while (Date.now() < deadline) {
      const stop = await p.locator(SELECTORS.stopButton).count()
      if (stop > 0) started = true
      const n = await p.locator(SELECTORS.assistant).count()
      if (n > before) {
        const txt = await p.locator(SELECTORS.assistant).last().innerText().catch(() => '')
        if (txt !== lastText) {
          lastText = txt
          stableSince = Date.now()
        }
        const idle = Date.now() - stableSince
        if (stop === 0 && ((started && idle > 1200) || (!started && idle > 2500))) break
      }
      if (await p.locator(SELECTORS.errorNotice).count()) {
        this.lastError = await p.locator(SELECTORS.errorNotice).first().innerText().catch(() => 'assistant error')
      }
      await sleep(300)
    }
    if (Date.now() >= deadline) timedOut = true

    this.assertOnMuse()
    const items = await p.locator(SELECTORS.assistant).evaluateAll(
      (els, start) => els.slice(start).map((e) => (e.innerText || '').trim()).filter(Boolean),
      before,
    )
    const reply = (items.length ? items[items.length - 1] : lastText).trim()
    const needsApproval = (await p.locator(SELECTORS.approvalStack).count()) > 0

    return {
      reply,
      messages: items,
      threadUrl: p.url(),
      elapsedMs: Date.now() - t0,
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(needsApproval ? { needsApproval: true } : {}),
    }
  }

  /** Send a prompt and wait for the full assistant reply. */
  async chat(prompt, opts = {}) {
    return this._serial(() => this._run(prompt, opts))
  }

  async readLast() {
    return this._serial(() => this._readLast())
  }

  async _readLast() {
    const p = await this.requirePage()
    await this.gotoApp()
    this.assertOnMuse()
    const n = await p.locator(SELECTORS.assistant).count()
    if (!n) return { reply: '', messages: [], threadUrl: p.url() }
    const reply = await p.locator(SELECTORS.assistant).last().innerText().catch(() => '')
    return { reply: reply.trim(), messages: [reply.trim()], threadUrl: p.url() }
  }

  /** List the chats shown in the Muse sidebar (Main chat, Channels, Side chats). */
  async listChats(query) {
    return this._serial(() => this._listChats(query))
  }

  async _listChats(query) {
    const p = await this.requirePage()
    await this.gotoApp()
    await sleep(400)
    this.assertOnMuse()
    let chats = await p.locator(SELECTORS.threadRow).evaluateAll((els) =>
      els.map((el) => ({
        title: (el.innerText || '').replace(/\s+/g, ' ').replace(/\s*More thread actions\s*$/i, '').trim(),
        active: el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true',
      })).filter((c) => c.title),
    )
    if (query) {
      const q = String(query).toLowerCase()
      chats = chats.filter((c) => c.title.toLowerCase().includes(q))
    }
    return { chats, threadUrl: p.url() }
  }

  /**
   * Open a chat. `target` can be:
   *   - a number         -> chat index from listChats()
   *   - a title/name     -> matched (substring, case-insensitive) against the sidebar
   *   - a https://muse.ai/thread/<id> URL or bare thread id (uuid) -> navigated to directly
   *   - null/undefined   -> the home / main chat
   */
  async openChat(target) {
    return this._serial(() => this._openChat(target))
  }

  async _openChat(target) {
    const p = await this.requirePage()
    if (target === null || target === undefined || target === '') {
      await this.gotoApp()
    } else if (typeof target === 'number') {
      await this.gotoApp()
      const row = p.locator(SELECTORS.threadRow).nth(target)
      if (!(await row.count())) throw new Error(`chat index ${target} out of range`)
      await row.click()
    } else {
      const s = String(target).trim()
      if (/^[a-z][a-z0-9+.-]*:/i.test(s) && s.includes('//')) {
        await p.goto(resolveThreadUrl(s), { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT })
      } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
        await p.goto(`https://muse.ai/thread/${s}`, { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT })
      } else {
        await this.gotoApp()
        const row = p.locator(SELECTORS.threadRow, { hasText: s }).first()
        if (!(await row.count())) throw new Error(`no chat matching "${s}"`)
        await row.click()
      }
    }
    await sleep(1200)
    await this.waitForComposer()
    return { ok: true, url: p.url() }
  }

  /** Read messages of the currently open chat. */
  async readChat(max = 100) {
    return this._serial(() => this._readChat(max))
  }

  async _readChat(max = 100) {
    const p = await this.requirePage()
    this.assertOnMuse()
    const all = await p.locator(SELECTORS.message).evaluateAll((els) =>
      els
        .map((el) => {
          const text = (el.innerText || '').replace(/^(You:|User message:|Assistant message:)\s*/i, '').trim()
          const media = [...new Set(
            [...el.querySelectorAll('a[href], img[src], video[src], source[src]')]
              .map((n) => n.href || n.currentSrc || n.src || (n.getAttribute && n.getAttribute('src')))
              .filter((u) => u && /^(https?:|blob:)/i.test(u)),
          )]
          return { role: el.getAttribute('data-message-role') || '', text, ...(media.length ? { media } : {}) }
        })
        .filter((m) => m.text || (m.media && m.media.length)),
    )
    return { messages: all.slice(-max), count: all.length, threadUrl: p.url() }
  }

  /** Extract media links (images/videos/attachments) from a chat's messages, optionally downloading. */
  async chatMedia(chat, opts = {}) {
    return this._serial(() => this._chatMedia(chat, opts))
  }

  async _chatMedia(chat, { download = false } = {}) {
    const p = await this.requirePage()
    if (chat !== undefined && chat !== null && chat !== '') await this._openChat(chat)
    else await this.gotoApp()
    this.assertOnMuse()
    const items = await p.locator(SELECTORS.message).evaluateAll((els) =>
      els
        .map((el, index) => {
          const role = el.getAttribute('data-message-role') || ''
          const urls = [...new Set(
            [...el.querySelectorAll('a[href], img[src], video[src], source[src]')]
              .map((n) => n.href || n.currentSrc || n.src || (n.getAttribute && n.getAttribute('src')))
              .filter((u) => u && /^(https?:|blob:)/i.test(u)),
          )]
          const text = (el.innerText || '').replace(/^(You:|User message:|Assistant message:)\s*/i, '').replace(/\s+/g, ' ').trim()
          return { index, role, text: text.slice(0, 120), urls }
        })
        .filter((m) => m.urls.length),
    )
    const all = [...new Set(items.flatMap((m) => m.urls))]
    const result = { items, urls: all, count: all.length, threadUrl: p.url() }
    if (download && all.length) result.downloads = await this._downloadMedia(all)
    return result
  }

  /** Save Muse-hosted media into the download folder. Everything else is reported, not fetched. */
  async _downloadMedia(urls) {
    const outDir = path.resolve(this.downloadDir)
    fs.mkdirSync(outDir, { recursive: true })
    const saved = []
    for (const u of urls) {
      const label = u.startsWith('blob:') ? 'blob' : u
      try {
        if (!isMuseMediaUrl(u)) throw new Error('refused: not a Muse media link')
        this.assertOnMuse()
        // Fetched inside the page: handles blob: URLs, and CORS still applies to redirects.
        const r = await this.page.evaluate(async ({ url, max }) => {
          try {
            const res = await fetch(url)
            const mime = res.headers.get('content-type') || ''
            if (!res.ok) return { error: `HTTP ${res.status}` }
            if (Number(res.headers.get('content-length')) > max) return { error: 'refused: file is too large' }
            const chunks = []
            let total = 0
            const reader = res.body.getReader()
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              total += value.length
              if (total > max) { await reader.cancel(); return { error: 'refused: file is too large' } }
              chunks.push(value)
            }
            const b64 = await new Promise((resolve, reject) => {
              const fr = new FileReader()
              fr.onload = () => resolve(String(fr.result).split(',')[1] || '')
              fr.onerror = () => reject(fr.error)
              fr.readAsDataURL(new Blob(chunks))
            })
            return { mime, b64 }
          } catch (e) { return { error: String(e) } }
        }, { url: u, max: MAX_DOWNLOAD_BYTES })
        if (r.error) throw new Error(r.error)
        const ext = mediaExtension(r.mime)
        if (!ext) throw new Error(`refused: not an allowed media type (${r.mime || 'unknown'})`)
        const buf = Buffer.from(r.b64, 'base64')
        const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const dest = path.join(outDir, `${unique}-${safeMediaName(u, ext)}`)
        fs.writeFileSync(dest, buf, { flag: 'wx' })
        saved.push({ url: label, file: dest, bytes: buf.length, mime: r.mime })
      } catch (e) {
        saved.push({ url: label, error: String((e && e.message) || e) })
      }
    }
    return { dir: outDir, saved }
  }

  /** Diagnostic: dump transcript HTML so selectors can be re-verified. */
  async dumpDom(maxChars = 20000) {
    return this._serial(() => this._dumpDom(maxChars))
  }

  async _dumpDom(maxChars = 20000) {
    const p = await this.requirePage()
    await this.gotoApp()
    this.assertOnMuse()
    const info = await p.evaluate((sels) => {
      const pick = (s) => document.querySelector(s)
      const log = pick('[role="log"]')
      const first = pick('[data-message-item]')
      const container = log || (first && first.parentElement) || document.body
      return {
        url: location.href,
        title: document.title,
        counts: {
          messages: document.querySelectorAll(sels.message).length,
          assistant: document.querySelectorAll(sels.assistant).length,
          user: document.querySelectorAll(sels.user).length,
          editor: document.querySelectorAll(sels.editor).length,
        },
        hasApproval: !!document.querySelector(sels.approvalStack),
        html: container.outerHTML,
      }
    }, SELECTORS)
    return { ...info, html: (info.html || '').slice(0, maxChars) }
  }

  async close() {
    if (this.ctx) {
      await this.ctx.close().catch(() => {})
      this.ctx = null
      this.page = null
    }
    return { ok: true }
  }
}

export const driver = new MuseDriver()
export default driver
