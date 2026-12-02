import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");
const PLUGIN_DIR = path.join(
  os.homedir(),
  ".gemini",
  "config",
  "plugins",
  "context-inspector"
);
const shouldDeploy = process.argv.includes("--deploy");
const shouldUninstall = process.argv.includes("--uninstall");

if (shouldUninstall) {
  if (fs.existsSync(PLUGIN_DIR)) {
    fs.rmSync(PLUGIN_DIR, { recursive: true, force: true });
    console.log(`Removed plugin from ${PLUGIN_DIR}`);
  } else {
    console.log(`Plugin not found at ${PLUGIN_DIR}`);
  }
  process.exit(0);
}

fs.mkdirSync(DIST, { recursive: true });

// 1. Bundle MCP server as self-contained ESM for Node 20+
await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "server.ts")],
  outfile: path.join(DIST, "server.mjs"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});

// 2. Bundle UI script into memory and inline into single-file HTML
const uiBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, "src", "ui", "app.ts")],
  bundle: true,
  write: false,
  format: "esm",
  target: "es2022",
  minify: true,
});

const jsCode = uiBuild.outputFiles[0].text;
const cssCode = fs.readFileSync(path.join(ROOT, "src", "ui", "styles.css"), "utf8");
const htmlTemplate = fs.readFileSync(path.join(ROOT, "src", "ui", "index.html"), "utf8");

const singleFileHtml = htmlTemplate
  .replace("/* __INLINE_CSS__ */", () => cssCode)
  .replace("/* __INLINE_JS__ */", () => jsCode);

fs.writeFileSync(path.join(DIST, "app.html"), singleFileHtml, "utf8");

console.log(
  `Built dist/server.mjs (${(fs.statSync(path.join(DIST, "server.mjs")).size / 1024).toFixed(1)} KB) and dist/app.html (${(Buffer.byteLength(singleFileHtml) / 1024).toFixed(1)} KB)`
);

if (shouldDeploy) {
  fs.mkdirSync(path.join(PLUGIN_DIR, "dist"), { recursive: true });
  fs.mkdirSync(path.join(PLUGIN_DIR, "assets"), { recursive: true });

  fs.copyFileSync(path.join(ROOT, "plugin", "plugin.json"), path.join(PLUGIN_DIR, "plugin.json"));
  fs.copyFileSync(
    path.join(ROOT, "plugin", "mcp_config.json"),
    path.join(PLUGIN_DIR, "mcp_config.json")
  );
  fs.copyFileSync(
    path.join(ROOT, "plugin", "assets", "logo.svg"),
    path.join(PLUGIN_DIR, "assets", "logo.svg")
  );
  fs.copyFileSync(path.join(DIST, "server.mjs"), path.join(PLUGIN_DIR, "dist", "server.mjs"));
  fs.copyFileSync(path.join(DIST, "app.html"), path.join(PLUGIN_DIR, "dist", "app.html"));

  console.log(`\nDeployed Context Inspector plugin to:\n  ${PLUGIN_DIR}\n`);
  console.log(
    "Next step: Restart Antigravity (or refresh MCP servers / plugins), then open 'Context' in the side pane."
  );
}
