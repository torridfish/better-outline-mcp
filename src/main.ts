import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { startServer } from "./http.js";

const config = loadConfig();
const app = createApp(config);
const { shutdown } = await startServer(app, config.publicUrl, config.port);

console.log(`better-outline-mcp listening on :${config.port}`);
console.log(`  ${config.mcpPath} -> this server, Outline API at ${config.internalUrl}`);
if (config.legacyPath) {
  console.log(`  ${config.legacyPath} -> ${config.internalUrl}/mcp (built-in Outline MCP)`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().then(() => process.exit(0));
  });
}
