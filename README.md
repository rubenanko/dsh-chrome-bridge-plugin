<p align="center"><img src="assets/logo.png" alt="dsh-chrome-bridge-plugin logo" width="240"></p>

# dsh-chrome-bridge-plugin

A [DeepSeek Harness](https://github.com/deepseek-ai) plugin that gives agents two first-class
tools backed by the DshChromeBridge browser relay: the zero-dependency **bridge server is
bundled here** (`bridge/`), and the Chrome extension lives in the sibling
[DshChromeBridge](https://github.com/rubenanko/DshChromeBridge) project.

| Tool | What it does |
| --- | --- |
| `chrome_search` | DuckDuckGo search executed in the **user's real Chrome browser** (structured title/url/snippet results) |
| `chrome_fetch` | Loads and extracts any web page in the **user's real Chrome browser** (text or HTML) |

Because the navigation happens in a real browser (residential IP, cookies, real
fingerprint), pages that block plain HTTP fetches — DuckDuckGo captchas, bot
walls — stay reachable. The agent never touches the DOM: the plugin submits a
job to the local bridge, and the browser extension does the work.

```
agent ──> chrome_search / chrome_fetch   (this plugin)
              │  POST /job · GET /job/:id
              ▼
        bridge  (bundled: bridge/server.mjs, zero-dependency Node HTTP server)
              │  polled by
              ▼
        Chrome MV3 extension  ──>  real browser tab ──> extracted content back
```

The bridge shares **only the HTTP protocol** with the extension (no code
dependency), and stays usable by any agent or script through the bundled CLI
(`bridge/search.mjs`, see below).

## Requirements

1. Node ≥ 18 (native `fetch`). The bridge is bundled (`bridge/server.mjs`) and
   auto-started by the plugin — or run it by hand: `node bridge/server.mjs`.
2. The DshChromeBridge Chrome extension loaded, with its **relay started**
   (popup button) and pointed at the same bridge URL/token.

## The bundled bridge

`bridge/` holds the relay itself (moved here from DshChromeBridge so the plugin
is self-contained):

- **`server.mjs`** — small dependency-free HTTP server keeping an in-memory job
  queue. Runs wherever the agent runs. Listens on `127.0.0.1:7788` (local
  only) by default:

  ```bash
  node bridge/server.mjs
  # optional:
  BRIDGE_PORT=7788 BRIDGE_TOKEN=a-secret node bridge/server.mjs
  ```

- **`search.mjs`** — CLI for any agent or script (the DSH tools wrap the same
  protocol):

  ```bash
  # DuckDuckGo search (structured title/url/snippet results)
  node bridge/search.mjs ddg "ECB monetary policy 2026"

  # With screenshot (saved to /tmp/dsh-chrome-bridge/<jobid>.png)
  node bridge/search.mjs ddg "lemon tart recipe" --screenshot

  # Any page: extracted text
  node bridge/search.mjs url "https://example.com/article"

  # Raw HTML + wait for a selector (SPA) + JSON output
  node bridge/search.mjs url "https://app.example.com/dashboard" \
    --selector "table.data" --extract html --html-out page.html --format json
  ```

  Exit codes: `0` success · `1` generic error · `2` **anti-bot challenge**.
  Full option list: `node bridge/search.mjs --help`.

- **`fake-extension.mjs`** — simulator for testing without Chrome:

  ```bash
  node bridge/server.mjs &          # terminal 1
  node bridge/fake-extension.mjs &  # terminal 2: simulates the extension
  node bridge/search.mjs ddg test   # terminal 3: should print 3 fake results
  node bridge/search.mjs ddg captcha-test  # triggers exit code 2 (simulated captcha)
  ```

**Bridge security**: bound to loopback by default, optional token, bounded
payload sizes (32 MB), jobs purged after 10 min, stale claims (> 2 min without
result) requeued. **Never expose the bridge without a token**: anyone reaching
the port could force navigations in your browser.

## Installation into a DSH profile

The plugin is a plain npm package (peer deps on `@deepseek-ai/dsh-tools` and
`@deepseek-ai/schemastery`):

```bash
# from this directory, into the "web" profile:
dsh plugin --profile web add /path/to/dsh-chrome-bridge-plugin
```

or through the Web GUI: **Settings → Plugins**. Then enable the bundle
`dsh-chrome-bridge-plugin` in the profile's bundle list (the `dsh.profile.bundles`
array of the profile's `package.json`) and restart (or let `dsh-hmr` reload) the
profile. The tools appear in every session of that profile.

The package ships the bundle manifest itself — `dsh.bundle.patch` pointing at
`cordis.patch.yml`, which inserts one row (`id: chrome-bridge`) over the profile
tree. To override configuration, update that row id from the user's own
`cordis.patch.yml`:

```yaml
- update:
    - id: chrome-bridge
      config:
        bridgeUrl: http://127.0.0.1:7788
        token: my-token
```

> The package is marked `"private": true` — remove that flag if you ever want
> to publish it.

## Configuration

Defaults match a local bridge with no token. Override them in the profile
config (Settings → Plugins, or the profile's patch layer):

| Key | Default | Meaning |
| --- | --- | --- |
| `bridgeUrl` | `http://127.0.0.1:7788` | Bridge base URL |
| `token` | `""` | Must match `BRIDGE_TOKEN` when the bridge runs with one |
| `jobTimeoutMs` | `90000` | CLI-side wait for a job to finish |
| `pageTimeoutMs` | `45000` | Browser-side load/extraction timeout |
| `pollMs` | `500` | Job polling interval |
| `screenshotDir` | `<tmpdir>/dsh-chrome-bridge` | Where screenshots are saved |
| `maxOutputChars` | `60000` | Cap on model-facing content per tool result |
| `autoStartBridge` | `true` | Spawn the bridge process at startup when nothing answers |
| `bridgeScript` | `""` | Path to `bridge/server.mjs`; empty = `$DSH_CHROME_BRIDGE_SCRIPT`, then the bundled `bridge/` |

## Automatic bridge start

At profile startup, if `autoStartBridge` is enabled (default) and nothing
answers on `bridgeUrl`, the plugin spawns the bridge itself:

```
spawn(process.execPath, <bridgeScript>, { BRIDGE_HOST, BRIDGE_PORT, BRIDGE_TOKEN })
```

- `BRIDGE_HOST`/`BRIDGE_PORT` are derived from `bridgeUrl`; `BRIDGE_TOKEN` from
  `token` (so plugin and bridge stay in sync).
- **Loopback only**: a remote `bridgeUrl` is never spawned against (the bridge
  is expected to run on the agent's machine).
- If the bridge is already running (manually started, or by another plugin),
  nothing is spawned — `/health` is probed first.
- The child is **killed when the plugin is disposed** (profile shutdown /
  unload). There is no auto-restart if the bridge crashes later: restart the
  profile or start the bridge by hand.
- Script resolution order: `bridgeScript` config → `$DSH_CHROME_BRIDGE_SCRIPT`
  → `<plugin>/bridge/server.mjs` (bundled). If none exists, auto-start is
  skipped with a warning.
- Standalone check: `node test/autostart.mjs` (spawn, idempotence, remote
  refusal, dispose).

## Tools

### `chrome_search`

- `query` (string, required) — the search query
- `screenshot` (boolean) — also save a screenshot of the results page

Returns a markdown source list (title, URL, snippet) plus a standing
cite-your-sources note; screenshots are saved to disk and their path returned.
Web content is always prefixed with an untrusted-content notice.

### `chrome_fetch`

- `url` (string, required) — http(s) page to load
- `extract` — `"auto"` (default), `"text"` or `"html"`
- `selector` — CSS selector the page must contain before extraction (JS pages)
- `screenshot` (boolean) — also save a screenshot of the page

Returns title, final URL, description and the page text (or HTML).

Both tools are registered `isConcurrencySafe: false`: the bridge serializes
jobs on purpose (rate limiting), so tool calls stay sequential too.

### Agent tabs in Chrome

The relay does not close the browser tab right after a job: it keeps one tab
per session regime (incognito or normal, per the extension's "User cookies"
toggle) and navigates that tab for the next job. The extension popup has an
**Auto-close idle tabs** switch (on by default): when on, the tab closes on
its own after 1 minute without a new tool call. Each agent tab also shows an
in-page panel (whale logo + label) listing the pages the agent visited, with a
per-entry delete; the panel header can be dragged to move it and the position
is remembered. The popup shows the same history. See the DshChromeBridge
README for details.

## Troubleshooting

- **"bridge unreachable"** — the bridge process is not running, or `bridgeUrl`
  is wrong. Test with `curl http://127.0.0.1:7788/health`.
- **Job times out** — the extension relay is stopped (its popup shows the relay
  state) or the extension is not loaded in Chrome.
- **Captcha error** — open the page once in Chrome and solve the challenge
  manually; the unblocking cookie then lets the relay work unattended.
- **Standalone check without DSH** — `node test/smoke.mjs` runs one search and
  one fetch against a live bridge (env: `BRIDGE_URL`, `BRIDGE_TOKEN`) and
  prints exactly what the tools would return.

## License

MIT