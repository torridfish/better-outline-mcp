import type { Config } from "../../src/config.js";

/**
 * Live tests need OUTLINE_PUBLIC_URL and OUTLINE_TOKEN. Without them every live test is skipped.
 * The token must have the "read" and "write" scopes.
 */
export const liveUrl = process.env.OUTLINE_PUBLIC_URL;
export const liveToken = process.env.OUTLINE_TOKEN;
export const liveEnabled = Boolean(liveUrl && liveToken);

/**
 * Optional: a base URL that reaches Outline itself, not through a reverse proxy. Without it, the tests call Outline at
 * OUTLINE_PUBLIC_URL, where `/mcp` can already be served by a deployed copy of this server instead of the built-in one.
 */
export const liveInternalUrl = process.env.OUTLINE_INTERNAL_URL;

export function liveConfig(): Config {
  const origin = new URL(liveUrl!).origin;
  const internalUrl = liveInternalUrl ? liveInternalUrl.replace(/\/+$/, "") : origin;
  return { publicUrl: origin, internalUrl, mcpPath: "/mcp", legacyPath: "/mcp0", port: 0, maxBodyBytes: 16 * 1024 * 1024 };
}
