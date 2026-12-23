/**
 * security.mjs — the limits the driver enforces. Pure helpers, no browser needed.
 *
 *   Navigation : only https://muse.ai/ and https://muse.ai/thread/<id>
 *   Attachments: only regular files inside MUSE_ATTACH_DIR (off when unset)
 *   Downloads  : only Muse media, only media types, only into the download folder
 */
import fs from 'node:fs'
import path from 'node:path'

export const APP_ORIGIN = 'https://muse.ai'
export const APP_URL = `${APP_ORIGIN}/`
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

const MEDIA_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
}

const parseUrl = (u) => {
  try { return new URL(u) } catch { return null }
}

/** Exact origin match: https://muse.ai.evil.com and http://muse.ai are both refused. */
export function isMuseUrl(u) {
  const url = parseUrl(u)
  return !!url && url.protocol === 'https:' && url.origin === APP_ORIGIN && !url.username && !url.password
}

/** Return a normalized thread URL, or throw. Query strings and fragments are dropped. */
export function resolveThreadUrl(u) {
  const url = parseUrl(u)
  if (isMuseUrl(u) && (url.pathname === '/' || /^\/thread\/[A-Za-z0-9_-]+\/?$/.test(url.pathname))) {
    return APP_ORIGIN + url.pathname
  }
  throw new Error('refused: only https://muse.ai/ and https://muse.ai/thread/<id> can be opened')
}

const isInside = (root, target) => {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Resolve attachments to real paths inside `attachDir`. Symlinks are followed before the check. */
export function resolveAttachments(files, attachDir) {
  if (!files || !files.length) return []
  if (!attachDir) {
    throw new Error('refused: attachments are off. Set MUSE_ATTACH_DIR to a folder to allow files from it')
  }
  const root = fs.realpathSync(attachDir)
  return files.map((f) => {
    if (typeof f !== 'string' || !f || /^[a-z][a-z0-9+.-]+:/i.test(f)) {
      throw new Error('refused: attachments must be local file paths, not URLs')
    }
    // Check the written path before touching it: resolving a UNC (network share) path would contact that server.
    const wanted = path.resolve(root, f)
    let real = null
    if (isInside(root, wanted) || isInside(path.resolve(attachDir), wanted)) {
      try { real = fs.realpathSync(wanted) } catch { /* missing */ }
    }
    // One message for "outside" and "missing", so callers cannot probe the disk.
    if (!real || !isInside(root, real) || !fs.statSync(real).isFile()) {
      throw new Error('refused: attachment is not a file inside MUSE_ATTACH_DIR')
    }
    return real
  })
}

/** Muse-hosted media only: in-page blobs and https://muse.ai/files/... */
export function isMuseMediaUrl(u) {
  if (typeof u !== 'string') return false
  if (u.startsWith('blob:')) return isMuseUrl(u.slice('blob:'.length))
  return isMuseUrl(u) && new URL(u).pathname.startsWith('/files/')
}

/** Extension for an allowed media type, or null when the type is not allowed. */
export function mediaExtension(mime) {
  return MEDIA_EXT[String(mime || '').split(';')[0].trim().toLowerCase()] || null
}

/** Build a harmless file name. The extension comes from the media type, never from the URL. */
export function safeMediaName(u, ext) {
  let base = 'media'
  try {
    base = decodeURIComponent(new URL(u).pathname).split(/[\\/]/).pop() || 'media'
  } catch { /* keep the default */ }
  base = base.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'media'
  return `${base}${ext}`
}
