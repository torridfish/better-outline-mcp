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
    expect(response.headers.get("www-authenticate")).toBe(challenge);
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
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { token: "tok" }));
    expect(response.status).toBe(429);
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
    expect(response.headers.get("allow")).toBe("POST");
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
  it.each(["/mcp", "/mcp0"])("describes %s with Outline as the authorization server", async (path) => {
    const app = createApp(testConfig, { fetch: fakeOutline({}).fetch });
    const response = await app.fetch(new Request(`https://outline.example.com/.well-known/oauth-protected-resource${path}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: `https://outline.example.com${path}`,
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

describe("legacy proxy", () => {
  it("forwards the request to /mcp on the internal URL and returns the response", async () => {
    const outline = fakeOutline({
      "/mcp": () => jsonResponse(200, { jsonrpc: "2.0", id: 1, result: { ok: true } }, { "x-upstream": "1" }),
    });
    const app = createApp(testConfig, { fetch: outline.fetch });
    const response = await app.fetch(mcpRequest("tools/list", {}, { token: "tok", path: "/mcp0", headers: { "mcp-protocol-version": "2025-06-18" } }));

    expect(response.status).toBe(200);
    expect(response.headers.get("x-upstream")).toBe("1");
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });

    const call = outline.calls[0]!;
    expect(call.url).toBe("http://outline:3000/mcp");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(call.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(call.headers["x-forwarded-proto"]).toBe("https");
    expect(call.headers["x-forwarded-host"]).toBe("outline.example.com");
    expect(call.headers).not.toHaveProperty("host");
    expect(JSON.parse(call.body as string)).toMatchObject({ method: "tools/list" });
    // The proxy does not check the token itself: Outline does.
    expect(outline.calls).toHaveLength(1);
  });

  it("rewrites the metadata URL in the 401 challenge to the legacy path", async () => {
    const outline = fakeOutline({
      "/mcp": () => jsonResponse(401, { ok: false, error: "authentication_required" }, { "www-authenticate": challenge }),
    });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("initialize", initializeParams, { path: "/mcp0" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://outline.example.com/.well-known/oauth-protected-resource/mcp0", scope="read write"',
    );
  });

  it("forwards GET without a body", async () => {
    const outline = fakeOutline({ "/mcp": () => jsonResponse(405, { error: "Method not allowed" }, { allow: "POST" }) });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(new Request("https://outline.example.com/mcp0"));
    expect(response.status).toBe(405);
    expect(outline.calls[0]).toMatchObject({ method: "GET", body: undefined });
  });

  it("answers 502 when Outline is not reachable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = createApp(testConfig, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    const response = await app.fetch(mcpRequest("initialize", initializeParams, { path: "/mcp0" }));
    expect(response.status).toBe(502);
  });

  it("is off when legacyPath is empty", async () => {
    const outline = fakeOutline({});
    const app = createApp({ ...testConfig, legacyPath: "" }, { fetch: outline.fetch });
    expect((await app.fetch(mcpRequest("initialize", initializeParams, { path: "/mcp0" }))).status).toBe(404);
    expect((await app.fetch(new Request("https://outline.example.com/.well-known/oauth-protected-resource/mcp0"))).status).toBe(404);
  });
});

describe("other routes", () => {
  it("answers the health check", async () => {
    const response = await createApp(testConfig, { fetch: fakeOutline({}).fetch }).fetch(new Request("https://outline.example.com/healthz"));
    expect(response.status).toBe(200);
  });

  it("answers 404 elsewhere", async () => {
    const response = await createApp(testConfig, { fetch: fakeOutline({}).fetch }).fetch(new Request("https://outline.example.com/api/auth.info"));
    expect(response.status).toBe(404);
  });
});
