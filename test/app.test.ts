import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { authInfo, fakeOutline, initializeParams, jsonResponse, mcpRequest, readRpc, testConfig } from "./helpers.js";

const challenge = 'Bearer resource_metadata="https://outline.example.com/.well-known/oauth-protected-resource/mcp", scope="read write"';

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP endpoint", () => {
  it("answers 401 with the OAuth challenge when there is no token", async () => {
    const outline = fakeOutline({});
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(challenge);
    expect(await response.json()).toMatchObject({ error: "authentication_required" });
    expect(outline.calls).toHaveLength(0);
  });

  it("answers 401 with the OAuth challenge when Outline rejects the token", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(401, { error: "authentication_required", message: "no" }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "expired" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(`${challenge}, error="invalid_token"`);
  });

  it("answers 403 when MCP access is turned off for the workspace, before any tool runs", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => ({ ...authInfo, team: { ...authInfo.team, preferences: { mcp: false } } }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("tools/call", { name: "browse_collections", arguments: {} }, { token: "tok" }));
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).toContain("MCP access is turned off for this Outline workspace");
    expect(outline.calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/auth.info"]);
  });

  it("adds the workspace guidance to the instructions", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => ({ ...authInfo, team: { ...authInfo.team, guidanceMCP: "Put meeting notes in [Meetings]." } }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok" }));
    const instructions: string = (await readRpc(response)).result.instructions;
    expect(instructions.endsWith("\n\nGuidance from the admins of this workspace:\nPut meeting notes in [Meetings].")).toBe(true);
    expect(instructions.startsWith("Tools for one Outline workspace")).toBe(true);
  });

  it("answers 502 without a challenge when Outline cannot check the token", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(500, { error: "internal_error", message: "boom" }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok" }));
    expect(response.status).toBe(502);
    expect(response.headers.get("www-authenticate")).toBeNull();
  });

  it("passes on a 429 from the token check", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }, { "retry-after": "7" }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
  });

  it("rejects Origin null", async () => {
    const outline = fakeOutline({});
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok", headers: { origin: "null" } }));
    expect(response.status).toBe(403);
    expect(outline.calls).toHaveLength(0);
  });

  it("rejects a body that is not JSON with 415", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(
      new Request("https://outline.example.com/mcp", { method: "POST", headers: { authorization: "Bearer tok", "content-type": "text/plain" }, body: "hello" }),
    );
    expect(response.status).toBe(415);
  });

  it("rejects a body over the size limit with 413", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const app = createApp({ ...testConfig, maxBodyBytes: 1024 }, { fetch: outline.fetch });
    const big = mcpRequest("tools/call", { name: "x", arguments: { text: "a".repeat(5000) } }, { token: "tok" });
    expect((await app.fetch(big)).status).toBe(413);
  });

  it("reuses one token check for requests within the cache time", async () => {
    let authCalls = 0;
    const outline = fakeOutline({
      "/api/auth.info": () => (++authCalls === 1 ? authInfo : jsonResponse(401, { error: "authentication_required", message: "expired" })),
    });
    const app = createApp(testConfig, { fetch: outline.fetch });
    expect((await app.fetch(mcpRequest("tools/list", {}, { token: "tok" }))).status).toBe(200);
    // Within the cache time, the same token is accepted without a new check.
    expect((await app.fetch(mcpRequest("tools/list", {}, { token: "tok" }))).status).toBe(200);
    expect(authCalls).toBe(1);
  });

  it("rejects a browser request from another origin before any Outline call", async () => {
    const outline = fakeOutline({});
    const app = createApp(testConfig, { fetch: outline.fetch });
    const response = await app.fetch(mcpRequest("initialize", initializeParams, { token: "tok", headers: { origin: "https://evil.example" } }));
    expect(response.status).toBe(403);
    expect(outline.calls).toHaveLength(0);
  });

  it("accepts the Outline origin", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const app = createApp(testConfig, { fetch: outline.fetch });
    const response = await app.fetch(mcpRequest("initialize", initializeParams, { token: "tok", headers: { origin: "https://outline.example.com" } }));
    expect(response.status).toBe(200);
  });

  it.each(["GET", "DELETE"])("answers 405 to %s", async (method) => {
    const response = await createApp(testConfig, { fetch: fakeOutline({}).fetch }).fetch(
      new Request("https://outline.example.com/mcp", { method, headers: { authorization: "Bearer tok" } }),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, PUT");
  });

  it("completes initialize and tools/list for a valid token", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const app = createApp(testConfig, { fetch: outline.fetch });

    const init = await app.fetch(mcpRequest("initialize", initializeParams, { token: "tok" }));
    expect(init.status).toBe(200);
    const initBody = await readRpc(init);
    expect(initBody.result.serverInfo).toMatchObject({ name: "better-outline" });
    expect(initBody.result.capabilities.tools).toBeDefined();
    expect(initBody.result.instructions).toContain("[brackets]");
    expect(initBody.result.instructions).toContain("A video player: [name 640x360](url)");

    const list = await app.fetch(mcpRequest("tools/list", {}, { token: "tok" }));
    expect(list.status).toBe(200);
    const listBody = await readRpc(list);
    expect(Array.isArray(listBody.result.tools)).toBe(true);

    // One token check serves both requests.
    expect(outline.calls.filter((c) => c.url.endsWith("/api/auth.info"))).toHaveLength(1);
  });

  it("serves the path with a trailing slash", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok", path: "/mcp/" }));
    expect(response.status).toBe(200);
  });
});

describe("OAuth protected resource metadata", () => {
  it("describes /mcp with Outline as the authorization server", async () => {
    const app = createApp(testConfig, { fetch: fakeOutline({}).fetch });
    const response = await app.fetch(new Request("https://outline.example.com/.well-known/oauth-protected-resource/mcp"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: "https://outline.example.com/mcp",
      resource_name: "Outline",
      authorization_servers: ["https://outline.example.com"],
      scopes_supported: ["read", "write"],
      bearer_methods_supported: ["header"],
    });
  });

  it("is not served for other paths", async () => {
    const app = createApp(testConfig, { fetch: fakeOutline({}).fetch });
    const response = await app.fetch(new Request("https://outline.example.com/.well-known/oauth-protected-resource/other"));
    expect(response.status).toBe(404);
  });
});

describe("other routes", () => {
  it("answers the health check", async () => {
    const response = await createApp(testConfig, { fetch: fakeOutline({}).fetch }).fetch(new Request("https://outline.example.com/healthz"));
    expect(response.status).toBe(200);
  });

  it("answers 404 elsewhere, also on another MCP-like path and its metadata, without calling Outline", async () => {
    const outline = fakeOutline({});
    const app = createApp(testConfig, { fetch: outline.fetch });
    expect((await app.fetch(new Request("https://outline.example.com/api/auth.info"))).status).toBe(404);
    expect((await app.fetch(mcpRequest("initialize", initializeParams, { token: "tok", path: "/mcp2" }))).status).toBe(404);
    expect((await app.fetch(new Request("https://outline.example.com/.well-known/oauth-protected-resource/mcp2"))).status).toBe(404);
    expect(outline.calls).toHaveLength(0);
  });
});
