# AGENTS.md — Muse-Chat-MCP (hardened fork)

## Map

- `security.mjs` — the limits: allowed URLs, attachment folder, downloadable media.
- `muse-driver.mjs` — browser driver (selectors, `_run`/`chat`, `_serial`).
- `muse-server.mjs` — MCP stdio server; `--login`, `--self-test`, `--dump-dom`.
- `test/` — unit tests, a stdio test, and the driver against a fake Muse page.

## Invariants (do not break)

- No network listener. stdio is the only way in.
- Do not hide that the browser is automated, and do not work around bot checks.
- Navigate only through `resolveThreadUrl` or `APP_URL`; call `assertOnMuse()` before reading, typing or attaching.
- Attach files only through `resolveAttachments`; save files only through `_downloadMedia`.
- All browser work is serialized through `driver._serial`.
- Send prompts verbatim, without role markers.
- Never commit `.muse-profile/`, `*.har` or tokens.

## Verify changes

```bash
npm test
npm audit
```
