# Antigravity Context Inspector

**See what is actually inside your agent's context window.**

Long agent sessions get slow, expensive and forgetful, and the tooling rarely tells you why. Context Inspector is an Antigravity side-pane plugin (an MCP App) that reads your local conversation transcripts and breaks the context window down into what is using it: tool outputs, file reads, thinking, your own messages, system prompt and tools. It then suggests what to trim. The idea is borrowed from Claude Code's `/context`.

Everything runs locally. It reads `~/.gemini/antigravity/brain/` and makes no network requests.

## What you get

| View | What it answers |
| --- | --- |
| **Detail** | How full is this conversation, and with what? A 20×10 token grid, category breakdown, per-turn growth chart, and the biggest offenders you can click open. |
| **Global** | Which of my conversations (and their subagents) are close to the limit right now? Grouped by project, with the subagent tree and a live "working" indicator. |
| **Recommendations** | What can I safely drop? Rule-based suggestions with estimated reclaimable tokens. |

### Details

- **Token accounting from real data.** Uses the usage fields recorded in the transcript (`input_tokens + cache_read_tokens`, cache hit rate, cumulative output). Per-category numbers are estimates, calibrated against the exact totals.
- **Compaction aware.** Detects `/compact` drops and scopes the breakdown to the window that is still live.
- **Context hogs.** Largest files, tool outputs and messages, with previews and an open-file button.
- **Recommendations.** Duplicate file reads, oversized tool outputs, stale outputs, large tool-call arguments, one tool dominating the context, heavy thinking share, heavy rules/memory files, low cache hit rate, and window pressure.
- **Subagent and swarm aware.** Child conversations are linked to their parent and shown as a tree.
- **Configurable thresholds.** Warn and danger levels are editable in the panel and stored locally.
- **Share the report.** Attach the summary to your next message, or send it into the chat.
- **Live.** Follows the latest conversation and refreshes every 3 seconds without stealing focus from open dropdowns.

## How it works

```mermaid
flowchart LR
    T["transcript.jsonl in brain/&lt;id&gt;/.system_generated/logs"] --> A["analyzer"]
    A -->|"ContextAnalysis"| S["MCP server (stdio)"]
    S -->|"open_context_inspector / app_get_context"| U["Single-file UI (side pane)"]
    U -->|"poll every 3s"| S
```

1. **Analyzer** (`src/analyzer/`) parses the JSONL transcript, finds compaction boundaries, attributes tokens to categories and calibrates the estimates against the logged totals. File stat caches keep polling cheap.
2. **Server** (`src/server.ts`) exposes the `open_context_inspector` tool, which the agent can call, and a UI-only `app_get_context` tool the panel uses to refresh and switch conversations.
3. **UI** (`src/ui/`) is bundled into one HTML file and served as an MCP App resource. No framework, no runtime dependencies.

### Known limits

- Category sizes are estimates (about 4 characters per token, then calibrated). Totals are exact, the split is not.
- Context window sizes are inferred from the model name. Override them from the panel if your model differs.
- It depends on the transcript format Antigravity writes today. If that format changes, the analyzer will need to follow.

## Install

Requires Node.js 20+ and Antigravity.

```bash
git clone https://github.com/mikobucz/antigravity-context-manager.git
cd antigravity-context-manager
npm install
npm run deploy
```

This builds the server and UI and installs the plugin into `~/.gemini/config/plugins/context-inspector/` (`%USERPROFILE%\.gemini\config\plugins\context-inspector\` on Windows). Restart Antigravity or refresh your plugins, then open the **Context** tab in the side pane. You can also ask the agent to open the Context Inspector.

> On Windows PowerShell, if `npm.ps1` is blocked by the execution policy, use `npm.cmd` instead.

**Update:** `git pull && npm install && npm run deploy`
**Uninstall:** `npm run uninstall-plugin`

## Development

```bash
npm run typecheck   # tsc --noEmit
npm run build       # dist/server.mjs + dist/app.html
npm run deploy      # build and install into the Antigravity plugins directory
```

Environment overrides, useful for testing against other transcripts:

- `ANTIGRAVITY_BRAIN_DIR`: transcript root (default `~/.gemini/antigravity/brain`)
- `CONTEXT_INSPECTOR_HTML`: UI bundle to serve instead of `dist/app.html`

### Layout

```text
build.mjs                     esbuild bundler and plugin installer
plugin/                       manifest, MCP launcher config, logo
src/
├── server.ts                 MCP server and UI resource host
├── analyzer/
│   ├── index.ts              analyzeConversation, text summary
│   ├── conversations.ts      listing, titles, subagent/parent linking
│   ├── recommendations.ts    rule-based trim suggestions
│   ├── types.ts              shared types and constants
│   └── utils.ts              parsing and formatting helpers
└── ui/
    ├── app.ts                wiring, polling, event handlers
    ├── shared.ts             state, limits, small helpers
    ├── views/                detail, global, recent-conversation strip
    ├── styles.css
    └── index.html            template the build inlines JS and CSS into
```

## License

MIT
