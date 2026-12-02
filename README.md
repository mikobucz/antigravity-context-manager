# Antigravity Context Inspector

A native Antigravity side-pane plugin (MCP App) modeled after Claude Code's `/context` view. It inspects your local Antigravity conversation transcripts in real time and shows exact token usage, cache hit rate, category breakdown, compaction events, and the biggest context hogs.

100% local — reads only from `~/.gemini/antigravity/brain/` and makes zero external network requests.

## Features

- **20×10 visual token grid** with `window` (full context window) and `active` (zoomed) scale modes, including autocompact buffer & free space.
- **Exact token accounting** from Antigravity's transcripts (`input_tokens + cache_read_tokens`, cache hit %, cumulative output tokens, and Turn-1 baseline).
- **Calibrated category breakdown**: `System & tools`, `Tool outputs`, `Tool call args`, `User messages`, `Assistant replies`, and `Thinking`.
- **Compaction detection**: automatically detects `/compact` drops and scopes the active breakdown to the post-compaction window.
- **Top context hogs**: inspect the largest files, tool outputs, and messages with click-to-preview and one-click `open file`.
- **Environment overview**: counts your installed MCP tools, memory/rules files, and skills.
- **Live auto-follow**: pins the 5 most recent conversations at the top and polls smoothly without interrupting open dropdowns.

## Prerequisites

- [Node.js](https://nodejs.org/) **20+**
- Google Antigravity

## Quick Install (macOS, Linux & Windows)

```bash
git clone <your-repo-url>
cd context_tool
npm install
npm run install-plugin
```

> **Windows PowerShell note:** If PowerShell blocks `npm.ps1` due to execution policy, use `npm.cmd install` and `npm.cmd run install-plugin`.

`npm run install-plugin` bundles the MCP server and single-file UI, then installs the plugin to:

- **macOS / Linux:** `~/.gemini/config/plugins/context-inspector/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\context-inspector\`

### Activate in Antigravity

1. Restart Antigravity (or open **Plugins Manager** and enable **Context Inspector**).
2. Open the **Context** tab in the side pane, or ask the agent:
   > *"Open the Context Inspector"*

## Updating & Uninstalling

```bash
# Update after pulling changes
git pull
npm install
npm run install-plugin

# Uninstall plugin from ~/.gemini/config/plugins/context-inspector
npm run uninstall-plugin
```

## Development

```bash
npm run typecheck   # Run TypeScript type checking
npm run build       # Bundle dist/server.mjs and dist/app.html
npm run deploy      # Build and copy into ~/.gemini/config/plugins/context-inspector
```

### Project Structure

```text
├── build.mjs               # esbuild bundler + cross-platform plugin installer
├── plugin/
│   ├── plugin.json         # Antigravity plugin manifest
│   ├── mcp_config.json     # MCP server launcher (${PLUGIN_ROOT}/dist/server.mjs)
│   └── assets/logo.svg     # Plugin icon
└── src/
    ├── analyzer.ts         # Transcript parser, compaction detector & token calibration
    ├── server.ts           # MCP server + UI resource host
    └── ui/
        ├── index.html      # Single-file HTML template
        ├── styles.css      # Terminal / Claude-style theme
        └── app.ts          # Interactive MCP App frontend
```

## License

MIT
