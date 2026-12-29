import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  analyzeConversation,
  formatTextSummary,
  listConversations,
} from "./analyzer/index.js";

const APP_URI = "ui://context-inspector/app.html";
const APP_MIME = "text/html;profile=mcp-app";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function readAppHtml(): string {
  const htmlPath =
    process.env.CONTEXT_INSPECTOR_HTML || path.join(__dirname, "app.html");
  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html><body style="font-family:system-ui;padding:16px"><h3>Context Inspector UI missing</h3><p>Expected bundled HTML at <code>${escHtml(htmlPath)}</code>.</p></body></html>`;
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function buildPayload(conversationId?: string, windowOverride?: number) {
  const conversations = listConversations(30);
  if (conversations.length === 0) {
    return {
      analysis: null,
      conversations: [],
      error: "No Antigravity conversation transcripts found yet.",
    };
  }
  const targetId =
    !conversationId || conversationId === "latest"
      ? conversations[0].id
      : conversationId;
  const analysis = analyzeConversation(targetId, windowOverride);
  return {
    analysis,
    conversations,
  };
}

const server = new McpServer(
  {
    name: "context-inspector",
    version: "1.1.0",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  }
);

server.registerResource(
  "context-inspector-ui",
  APP_URI,
  {
    title: "Context Inspector UI",
    description: "Interactive Antigravity context window breakdown panel",
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: readAppHtml(),
      },
    ],
  })
);

server.registerTool(
  "open_context_inspector",
  {
    title: "Context Inspector",
    description:
      "Inspect the live context window usage of an Antigravity conversation: exact token counts, cache hit rate, Claude-style category breakdown, turn-by-turn growth chart, and top context hogs.",
    inputSchema: {
      conversationId: z
        .string()
        .optional()
        .describe(
          "Conversation UUID to inspect. Defaults to the most recently updated conversation."
        ),
      windowOverride: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional custom context window size in tokens."),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Context" },
          { type: "global", title: "Context Inspector" },
        ],
      },
    },
  },
  async ({ conversationId, windowOverride }) => {
    try {
      const payload = buildPayload(conversationId, windowOverride);
      const summary = payload.analysis
        ? formatTextSummary(payload.analysis)
        : payload.error || "No conversations found.";
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to analyze context: ${message}` }],
        structuredContent: {
          analysis: null,
          conversations: listConversations(30),
          error: message,
        },
      };
    }
  }
);

server.registerTool(
  "app_get_context",
  {
    title: "Fetch Context Analysis (App Only)",
    description: "App-only tool used by the Context Inspector UI to refresh or switch conversations.",
    inputSchema: {
      conversationId: z.string().optional(),
      windowOverride: z.number().int().positive().optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async ({ conversationId, windowOverride }) => {
    try {
      const payload = buildPayload(conversationId, windowOverride);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: message }],
        structuredContent: {
          analysis: null,
          conversations: listConversations(30),
          error: message,
        },
      };
    }
  }
);

server.registerTool(
  "app_list_conversations",
  {
    title: "List Conversations (App Only)",
    description: "App-only tool to list recent Antigravity conversations.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional(),
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  async ({ limit }) => {
    const conversations = listConversations(limit ?? 30);
    return {
      content: [{ type: "text", text: `Found ${conversations.length} conversations` }],
      structuredContent: { conversations } as unknown as Record<string, unknown>,
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("context-inspector server fatal error:", err);
  process.exit(1);
});
