import type { Config } from "../../src/config.js";

/**
 * Live tests need OUTLINE_PUBLIC_URL and OUTLINE_TOKEN. Without them every live test is skipped.
 * The token must have the "read" and "write" scopes.
 */
export const liveUrl = process.env.OUTLINE_PUBLIC_URL;
export const liveToken = process.env.OUTLINE_TOKEN;
export const liveEnabled = Boolean(liveUrl && liveToken);

export function liveConfig(): Config {
  const origin = new URL(liveUrl!).origin;
  return { publicUrl: origin, internalUrl: origin, mcpPath: "/mcp", port: 0, maxBodyBytes: 16 * 1024 * 1024, maxUploadBytes: 50 * 1024 * 1024 };
}
