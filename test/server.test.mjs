import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { launchOptions } from '../muse-driver.mjs'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('the server offers its tools over stdio and opens no HTTP port', async (t) => {
  const client = new Client({ name: 'test', version: '0' })
  // Ask for the old port explicitly: the setting must have no effect any more.
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'muse-server.mjs')],
    env: { ...process.env, MUSE_SHIM_PORT: '18787' },
    stderr: 'ignore',
  }))
  t.after(() => client.close())
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((x) => x.name).sort(), ['muse_chat', 'muse_chats', 'muse_close', 'muse_dump_dom', 'muse_login',
    'muse_media', 'muse_new_chat', 'muse_open_chat', 'muse_read_chat', 'muse_read_last', 'muse_status'])
  assert.equal('dir' in tools.find((x) => x.name === 'muse_media').inputSchema.properties, false)

  const open = await new Promise((resolve) => {
    const s = net.connect(18787, '127.0.0.1')
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => resolve(false))
  })
  assert.equal(open, false)
})

test('no listener, debugger attach or automation hiding in the source', () => {
  for (const f of fs.readdirSync(root).filter((x) => x.endsWith('.mjs'))) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    assert.doesNotMatch(src, /createServer|\.listen\(|connectOverCDP|AutomationControlled|enable-automation|ignoreDefaultArgs/, f)
  }
  assert.equal('ignoreDefaultArgs' in launchOptions(), false)
})
