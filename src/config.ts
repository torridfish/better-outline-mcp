export interface Config {
  /** Public origin of the Outline instance, for example https://outline.example.com. No trailing slash. */
  publicUrl: string;
  /** Base URL that this server uses to call Outline. Defaults to publicUrl. */
  internalUrl: string;
  /** Path that serves this MCP server. */
  mcpPath: string;
  /** Path that proxies to the MCP server that is built into Outline. Empty string disables the proxy. */
  legacyPath: string;
  port: number;
  /** Largest request body that the server reads, in bytes. */
  maxBodyBytes: number;
}

function origin(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL, got "${value}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${name} must use http or https, got "${value}"`);
  }
  return url.origin;
}

function path(name: string, value: string): string {
  if (value === "") {
    return value;
  }
  if (!/^\/[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`${name} must be one path segment such as "/mcp", got "${value}"`);
  }
  return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const publicRaw = env.OUTLINE_PUBLIC_URL;
  if (!publicRaw) {
    throw new Error("OUTLINE_PUBLIC_URL is required");
  }
  const publicUrl = origin("OUTLINE_PUBLIC_URL", publicRaw);
  const internalUrl = env.OUTLINE_INTERNAL_URL ? origin("OUTLINE_INTERNAL_URL", env.OUTLINE_INTERNAL_URL) : publicUrl;
  const mcpPath = path("MCP_PATH", env.MCP_PATH ?? "/mcp");
  const legacyPath = path("LEGACY_MCP_PATH", env.LEGACY_MCP_PATH ?? "/mcp0");
  if (mcpPath === "") {
    throw new Error("MCP_PATH must not be empty");
  }
  if (mcpPath === legacyPath) {
    throw new Error("MCP_PATH and LEGACY_MCP_PATH must be different");
  }
  for (const [name, value] of [["MCP_PATH", mcpPath], ["LEGACY_MCP_PATH", legacyPath]] as const) {
    if (value === "/healthz") {
      throw new Error(`${name} must not be "/healthz": that path is the health check`);
    }
  }
  const port = Number(env.PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer from 1 to 65535, got "${env.PORT}"`);
  }
  const maxBodyBytes = Number(env.MAX_BODY_BYTES ?? String(16 * 1024 * 1024));
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new Error(`MAX_BODY_BYTES must be an integer of at least 1024, got "${env.MAX_BODY_BYTES}"`);
  }
  return { publicUrl, internalUrl, mcpPath, legacyPath, port, maxBodyBytes };
}
