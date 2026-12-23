# Muse-Chat-MCP (hardened fork)

Use Meta Muse ([muse.ai](https://muse.ai)) from an MCP client such as Claude, with your own account and quota.
The server drives a real Chrome window that you signed in to: it types into the composer and reads the reply.

Fork of [duclm1x1/Muse-Chat-MCP](https://github.com/duclm1x1/Muse-Chat-MCP) (MIT). Unofficial, not affiliated with Meta.

## What this fork changes

| Original | This fork |
| --- | --- |
| Opened an unauthenticated HTTP API on port 8787, callable from any website | Removed, along with the CLI that needed it. MCP over stdio only |
| Launched Chrome with flags that hide automation | Removed. Chrome runs with Playwright's defaults |
| Could open any URL | Only `https://muse.ai/` and `https://muse.ai/thread/<id>` |
| Could attach any file on disk, or any URL | Off by default. Only files inside `MUSE_ATTACH_DIR` |
| Could save any link from a chat to any folder | Only Muse-hosted images, video and audio, only into one folder |
| Could attach to a Chrome on debug port 9222 | Removed. Dedicated profile only |
| Self-test closed Chrome during sign-in | `npm run login` waits up to 5 minutes |
| Floating dependency versions | Exact versions and a committed lockfile |

## Setup

Needs Node.js 18+ and Google Chrome (or Edge with `MUSE_CHANNEL=msedge`).

```bash
npm ci --ignore-scripts
npm test
npm run login      # sign in to Muse in the window that opens
npm run selftest   # should print "loggedIn":true
```

Then register the server with your MCP client (see `examples/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "muse": {
      "command": "node",
      "args": ["/absolute/path/to/Muse-Chat-MCP/muse-server.mjs"]
    }
  }
}
```

## Tools

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `muse_status` | | Browser, sign-in and composer state |
| `muse_login` | `timeout_sec?` | Wait for you to sign in |
| `muse_chat` | `prompt`, `timeout_sec?`, `new_thread?`, `files?`, `chat?` | Send a message and return the reply |
| `muse_new_chat` | | Start a side chat |
| `muse_read_last` | | Latest reply, sends nothing |
| `muse_chats` | `query?` | List chats |
| `muse_open_chat` | `target` | Open a chat by title, index, thread URL or id |
| `muse_read_chat` | `chat?`, `max?` | Read a chat |
| `muse_media` | `chat?`, `download?` | List media links, optionally save them |
| `muse_dump_dom` | `max_chars?` | Diagnostics when Muse changes its page |
| `muse_close` | | Close the browser |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MUSE_PROFILE_DIR` | `./.muse-profile` | Chrome profile that holds your sign-in |
| `MUSE_ATTACH_DIR` | unset (off) | The only folder files may be attached from |
| `MUSE_DOWNLOAD_DIR` | `./downloads` | The only folder media is saved to |
| `MUSE_CHANNEL` | `chrome` | `chrome` or `msedge` |
| `MUSE_HEADLESS=1` | off | No window (sign in first) |
| `MUSE_LAUNCH_TIMEOUT_MS` | `60000` | Launch and navigation timeout |

## Remaining risks

- **Terms of service.** Automating a consumer account may break Meta's terms and could get it restricted. Check them, and consider a secondary account. If Muse blocks the automated browser, use Meta's official API rather than working around it.
- **Your profile is a credential.** Anyone with a copy of `.muse-profile/` may be able to use your session. Never share or commit it.
- **Prompts go to Meta.** Do not send secrets or personal data.
- **Replies are untrusted.** A Muse reply can contain instructions aimed at your assistant. The tool descriptions say to treat it as data, but keep approval prompts on in your MCP client.
- **It can break.** The driver depends on Muse's page structure. The tests use a fake page, so they do not detect a Muse redesign.

## License

[MIT](LICENSE) © 2026 duclm1x1
