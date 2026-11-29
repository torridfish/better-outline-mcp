import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { initializeParams, readRpc } from "../helpers.js";
import { liveConfig, liveEnabled, liveInternalUrl, liveToken } from "./env.js";

function request(path: string, method: string, params: unknown, token: string | undefined): Request {
  return new Request(`${liveConfig().publicUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe.skipIf(!liveEnabled)("app against a real Outline", () => {
  it("accepts a real token on the MCP path", async () => {
    const app = createApp(liveConfig());
    const response = await app.fetch(request("/mcp", "initialize", initializeParams, liveToken));
    expect(response.status).toBe(200);
    expect((await readRpc(response)).result.serverInfo.name).toBe("better-outline");
  });

  it("rejects a token that Outline does not know", async () => {
    const app = createApp(liveConfig());
    const response = await app.fetch(request("/mcp", "initialize", initializeParams, "ol_api_this_token_does_not_exist"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp\"");
  });

  // Needs OUTLINE_INTERNAL_URL: at the public URL, /mcp can be a deployed copy of this server, not the built-in server.
  it.skipIf(!liveInternalUrl)("proxies the legacy path to the MCP server that is built into Outline", async () => {
    const app = createApp(liveConfig());
    const response = await app.fetch(request("/mcp0", "tools/list", {}, liveToken));
    expect(response.status).toBe(200);
    const names = (await readRpc(response)).result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("list_collections");
  });

  it("returns the legacy challenge when the legacy path gets no token", async () => {
    const app = createApp(liveConfig());
    const response = await app.fetch(request("/mcp0", "tools/list", {}, undefined));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp0\"");
  });
});
