import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  isMuseMediaUrl, isMuseUrl, mediaExtension, resolveAttachments, resolveThreadUrl, safeMediaName,
} from '../security.mjs'

test('only the exact muse.ai origin is trusted', () => {
  assert.ok(isMuseUrl('https://muse.ai/thread/abc'))
  for (const u of ['http://muse.ai/', 'https://muse.ai.evil.com/', 'https://evil.com/?muse.ai', 'https://muse.ai@evil.com/',
    'https://user@muse.ai/', 'https://muse.ai:8443/', 'https://x.muse.ai/', 'file:///C:/muse.ai', 'about:blank', '', null]) {
    assert.equal(isMuseUrl(u), false, String(u))
  }
})

test('only the home page and threads can be opened', () => {
  assert.equal(resolveThreadUrl('https://muse.ai/thread/a-1?x=1#y'), 'https://muse.ai/thread/a-1')
  assert.equal(resolveThreadUrl('https://muse.ai'), 'https://muse.ai/')
  for (const u of ['https://evil.com/thread/a', 'https://muse.ai/settings', 'https://muse.ai/thread/../settings',
    'http://127.0.0.1:8080/', 'file:///C:/x', 'javascript:alert(1)']) {
    assert.throws(() => resolveThreadUrl(u), /refused/, u)
  }
})

test('attachments stay inside the allowed folder', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-attach-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'ok')
  const sibling = path.join(base, 'ok-secret')
  fs.mkdirSync(root)
  fs.mkdirSync(sibling)
  fs.writeFileSync(path.join(root, 'a.png'), 'a')
  fs.writeFileSync(path.join(sibling, 's.txt'), 's')

  const real = fs.realpathSync(path.join(root, 'a.png'))
  assert.deepEqual(resolveAttachments(['a.png'], root), [real])
  assert.deepEqual(resolveAttachments([path.join(root, 'a.png')], root), [real])
  assert.deepEqual(resolveAttachments([], ''), [])
  assert.throws(() => resolveAttachments(['a.png'], ''), /attachments are off/)

  fs.symlinkSync(sibling, path.join(root, 'link'), 'junction')
  for (const f of ['../ok-secret/s.txt', path.join(sibling, 's.txt'), 'link/s.txt', 'link', '.', 'missing.png',
    '\\\\evil.example\\share\\x', '//evil.example/share/x', 'https://evil.com/x.png', 'file:///C:/x', 'data:text/plain,x', '', { path: 'a.png' }]) {
    assert.throws(() => resolveAttachments([f], root), /refused/, JSON.stringify(f))
  }
})

test('only Muse media links are downloadable', () => {
  assert.ok(isMuseMediaUrl('https://muse.ai/files/x/a.mp4'))
  assert.ok(isMuseMediaUrl('blob:https://muse.ai/123'))
  for (const u of ['https://muse.ai/api/logout', 'https://muse.ai/files/../api/x', 'https://evil.com/files/a.png',
    'blob:https://evil.com/1', 'http://169.254.169.254/files/x', undefined]) {
    assert.equal(isMuseMediaUrl(u), false, String(u))
  }
})

test('download names cannot escape the folder or pick their own extension', () => {
  assert.equal(mediaExtension('image/png; charset=x'), '.png')
  for (const m of ['text/html', 'application/x-msdownload', 'image/svg+xml', '', undefined]) assert.equal(mediaExtension(m), null)
  for (const u of ['https://muse.ai/files/..%2F..%2F..%2Fevil.exe', 'https://muse.ai/files/..%5C..%5Cevil.bat', 'https://muse.ai/files/%ZZ', 'https://muse.ai/files/a:b.png']) {
    assert.match(safeMediaName(u, '.png'), /^[A-Za-z0-9_-]+\.png$/, u)
  }
})
