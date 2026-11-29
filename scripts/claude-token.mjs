#!/usr/bin/env node
// Prints the OAuth access token that Claude Code stored for one MCP server, for use in live tests.
// Usage: OUTLINE_TOKEN=$(node scripts/claude-token.mjs https://outline.example.com/mcp) npm run test:live
// The token is short-lived. Claude Code refreshes it when it next calls a tool of that server.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const serverUrl = process.argv[2];
if (!serverUrl) {
  console.error("Usage: claude-token.mjs <mcp server url>");
  process.exit(2);
}
const file = join(homedir(), ".claude", ".credentials.json");
const entries = Object.values(JSON.parse(readFileSync(file, "utf8")).mcpOAuth ?? {});
const entry = entries.find((e) => e.serverUrl === serverUrl && e.accessToken);
if (!entry) {
  console.error(`No stored token for ${serverUrl} in ${file}`);
  process.exit(1);
}
if (entry.expiresAt && entry.expiresAt < Date.now()) {
  console.error(`The stored token for ${serverUrl} expired at ${new Date(entry.expiresAt).toISOString()}. Call a tool of that server in Claude Code to refresh it.`);
  process.exit(1);
}
process.stdout.write(entry.accessToken);
