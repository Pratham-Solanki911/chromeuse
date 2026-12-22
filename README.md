# ChromeUse

Google Antigravity had no native Chrome extension. Driving a logged-in browser meant opening `chrome://inspect/#remote-debugging`, clicking permission dialogs every session, and staring at a warning bar across every tab.

So I built one.

ChromeUse is a zero-dependency Chrome Manifest V3 extension and universal MCP server. Install it once, and Antigravity, Claude, Cursor, or Windsurf can operate your live Chrome profile silently in under 15 ms per DOM action.

No remote debugging flags. No `"started debugging this browser"` banner. No external npm packages.

![ChromeUse system architecture](assets/architecture.png)

## 30-second setup

1. Open `chrome://extensions`, switch on **Developer mode**, click **Load unpacked**, and pick the [`extension/`](./extension) folder.
2. Register the local Native Messaging bridge (Node 20+, auto-detects your extension ID on Windows, macOS, and Linux):

```bash
node mcp-server.mjs --install
```

3. Click the reload icon on **ChromeUse** in `chrome://extensions`. The toolbar badge turns green (`ON`).
4. Add `chrome-use` to your MCP config (`~/.gemini/config/mcp_config.json` for Antigravity):

```json
{
  "mcpServers": {
    "chrome-use": {
      "command": "node",
      "args": ["/absolute/path/to/chromeuse/mcp-server.mjs"]
    }
  }
}
```

### Sharing with non-technical users

If someone does not have Node.js installed, build a self-contained release bundle:

```bash
node scripts/build-release.mjs
```

The script compiles single-file Windows (`chromeuse.exe`) and Linux (`chromeuse-linux`) binaries via Node Single Executable Applications, signs `chromeuse.crx` with a deterministic extension ID, and writes one-click installers (`Install-Windows.bat` and `Install-Linux.sh`).

## Five engineering decisions that mattered

### 1. Native Messaging instead of localhost WebSockets

Most browser bridges open a WebSocket from the extension to `127.0.0.1`. That works until you close your IDE, at which point Chrome logs hundreds of `net::ERR_CONNECTION_REFUSED` errors in `chrome://extensions`.

ChromeUse runs over Chrome's OS-level Native Messaging pipe (`com.chromeuse.bridge`, 4-byte LE32 framing). When your IDE is closed, the extension stays quiet.

When you open two or three IDE windows against one Chrome profile, the first `mcp-server.mjs` process claims the loopback relay and the others proxy over HTTP keep-alive connections. One browser, multiple concurrent agents.

### 2. Zero `chrome.debugger` permission

Asking for the `debugger` permission buys raw CDP access at an annoying price: Chrome pins `"ChromeUse started debugging this browser"` over every window whenever an agent touches a tab.

ChromeUse removes `"debugger"` from [`manifest.json`](./extension/manifest.json) completely. Screenshots run through `captureVisibleTab` and an off-thread `OffscreenCanvas`, drags synthesize full pointer and HTML5 DragEvent sequences, and large file uploads stream in 384 KB base64 chunks into `DataTransfer` to stay below Chrome's 1 MB Native Messaging frame ceiling.

### 3. Sub-15 ms actions through persistent frame ports

Injecting a fresh content script on every click burns 100 to 250 ms of cold startup overhead, and calling `getComputedStyle()` on thousands of nodes triggers expensive CSS layout recalculations.

ChromeUse opens a persistent `chrome.runtime.Port` per frame on first touch and filters hidden nodes with Blink's C++ `element.checkVisibility()` API. Multi-step form fills and clicks batch inside a single `act` call and return an updated page snapshot in the same round-trip.

### 4. Sharing a live browser without fighting the human

An agent running in your real Chrome profile is a guest. Earlier prototypes taught me the hard way what bad guests do: leave 14 abandoned tabs open, drag your `Ctrl+T` tabs into the agent's tab group, park a floating status bar directly on top of a Submit button, and re-submit forms you already finished.

![ChromeUse shared browser and human takeover loop](assets/human-loop.png)

ChromeUse enforces strict boundaries in [`background.js`](./extension/background.js):

- **Tab group isolation:** Agent tabs open in the background inside a cyan `AI Agent` tab group. If Chrome inherits that group onto a human `Ctrl+T` tab, ChromeUse ungroups your tab immediately.
- **Idle cleanup:** Any agent tab left untouched for 5 minutes closes automatically (configurable in the Side Panel).
- **Human awareness (`isTrusted`):** Real manual edits, clicks, and form submits are recorded by label without logging raw passwords. If you finish a form and the tab closes, the model receives `[USER_COMPLETED_AND_TAB_CLOSED]` instead of assuming a crash and opening the form again.
- **Unobstructed takeover (`Alt+S`):** No persistent floating pill sits on the page by default. Press `Alt+S` to lock the current tab, edit whatever you want without the agent jumping tabs, and hand control back with a one-line steering note.

### 5. Self-healing two ugly real-world Chrome bugs

Two production failures only show up after leaving Chrome open across days of real work.

First, after Windows sleep and wake cycles, Chrome's `--type=gpu-process` occasionally stalls its DirectComposition surface. The DOM stays responsive, the tab paints solid gray, and `captureVisibleTab` fails with `image readback failed`. When that error hits, [`mcp-server.mjs`](./mcp-server.mjs) restarts only Chrome's GPU child process (zero tabs closed), waits 900 ms for swapchain recovery, and retries the screenshot.

Second, Chrome Memory Saver unloads idle background tabs (`tab.discarded === true`). Calling `chrome.scripting.executeScript` on a discarded tab returns a misleading `"Extension manifest must request permission to access the respective host"` error even when `<all_urls>` is granted. ChromeUse detects sleeping tabs and wakes them cleanly before script injection.

## MCP tools (13)

| Tool | Read-only | What it does |
| :--- | :---: | :--- |
| `tabs` | No | List open tabs (marks active, `[AI Agent]`, and `sleeping` tabs), open, activate, reload, navigate history, group, `close`, or `close_agent_tabs`. |
| `navigate` | No | Load a URL, wait for completion, and return an interactive `[ref_N]` snapshot in one call. |
| `read_page` | Yes | Compact DOM and accessibility outline with stable `[ref_N]` IDs (`interactive`, `full`, or `markdown`). Pierces open Shadow DOM and iframes without mutating page attributes. |
| `find` | Yes | Locate elements by label, placeholder, text, role, or CSS selector and return matching `[ref_N]` IDs and coordinates. |
| `act` | No | Click, hover, fill, type, press keys, select, check, scroll inner SPA containers, or wait. Accepts a `steps` array plus `returnSnapshot: true` for single-trip batching. |
| `form_input` | No | Populate multiple inputs, selects, checkboxes, radios, and `contenteditable` editors (Gmail, Slack, Notion) in one call. |
| `computer` | No | Capture viewport, element, or region screenshots (`captureVisibleTab` + `OffscreenCanvas`), coordinate clicks, and synthetic drags. |
| `wait_for` | Yes | In-page `MutationObserver` wait for selectors, text changes, URL changes, or tab load without polling loops. |
| `evaluate` | No | Run sync or async JavaScript in `MAIN` or `ISOLATED` world, with CSP-safe fallbacks for common page reads. |
| `console_logs` | Yes | Read `console` output and uncaught page errors on agent-touched tabs. |
| `network_requests` | Yes | Read the per-tab passive ring buffer (`method`, `status`, `type`, `durationMs`, `url`) captured via `chrome.webRequest`. |
| `cookies` | No | List, read, set, or delete cookies, including `HttpOnly` session cookies. |
| `upload_file` | No | Attach local files directly to `<input type="file">` via chunked `DataTransfer` without opening an OS file picker. |

## Security model

The extension runs with `connect-src 'self'`, so it cannot make outbound network requests.

The local loopback relay binds strictly to `127.0.0.1`, rejects HTTP requests carrying browser `Origin` or `Sec-Fetch-Site` headers, and requires a user-only `0600` token (`~/.chromeuse-bridge.token`).

No static `content_scripts` run across all tabs. Code injects into Chrome's `ISOLATED` world only on tabs you explicitly hand to a model.

Click the **ChromeUse** toolbar icon at any time to open the Side Panel and toggle **Pause** (`OFF`), cutting the Native Messaging pipe immediately.

## Verification

Run the built-in self-test suite with zero external test frameworks:

```bash
npm test
```

The tripwire verifies 4-byte LE32 Native Messaging framing, fragmented >64 KB RFC 6455 WebSocket frames with interleaved pings, browser `Origin` rejection, Leader/Peer relay forwarding, strict MCP tool schema compliance, GPU readback self-heal retries, and sleeping-tab auto-wake inside a sandboxed service worker.

## Layout

```text
├── assets/
│   ├── architecture.png      # Request path and zero-debugger bridge diagram
│   └── human-loop.png        # Tab isolation and human takeover flow diagram
├── extension/
│   ├── manifest.json         # MV3 manifest (Native Messaging, Side Panel, zero debugger)
│   ├── background.js         # Router, tab-group isolation, auto-close, human activity ledger
│   ├── dom-agent.js          # Persistent port DOM engine, checkVisibility() scan, Alt+S bar
│   ├── offscreen.html        # Offscreen screenshot canvas host
│   ├── offscreen.js          # DPI crop and JPEG/PNG/WebP compression
│   ├── sidepanel/            # 3-view Side Panel (Live Activity, Agent Tabs, Settings)
│   └── icons/                # Extension icons (16, 48, 128)
├── scripts/
│   └── build-release.mjs     # Standalone Windows/Linux SEA binary + CRX packager
├── mcp-server.mjs            # Zero-dependency MCP stdio server, Native host, installer, tests
└── package.json              # Scripts: setup, start, test
```
