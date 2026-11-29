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

  it.each(["https://evil.example", "null"])("rejects Origin %s on the legacy path too", async (origin) => {
    const outline = fakeOutline({});
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("tools/list", {}, { token: "tok", path: "/mcp0", headers: { origin } }));
    expect(response.status).toBe(403);
    expect(outline.calls).toHaveLength(0);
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
    const response = await app.fetch(
      mcpRequest("tools/list", {}, {
        token: "tok",
        path: "/mcp0?x=1&y=2",
        headers: {
          "mcp-protocol-version": "2025-06-18",
          host: "evil.example",
          connection: "keep-alive, x-secret-hop",
          "x-secret-hop": "1",
          cookie: "accessToken=session",
          "x-forwarded-host": "evil.example",
          "x-forwarded-for": "10.0.0.1",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-upstream")).toBe("1");
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });

    const call = outline.calls[0]!;
    expect(call.url).toBe("http://outline:3000/mcp?x=1&y=2");
    expect(call.redirect).toBe("manual");
    for (const name of ["connection", "x-secret-hop", "cookie", "x-forwarded-for"]) {
      expect(call.headers).not.toHaveProperty(name);
    }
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

  it("removes hop-by-hop headers from the upstream response", async () => {
    const outline = fakeOutline({
      "/mcp": () => jsonResponse(200, { ok: 1 }, { connection: "x-internal", "x-internal": "1", "keep-alive": "timeout=5", "x-kept": "1" }),
    });
    const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("tools/list", {}, { token: "tok", path: "/mcp0" }));
    expect(response.headers.get("x-kept")).toBe("1");
    for (const name of ["connection", "x-internal", "keep-alive"]) {
      expect(response.headers.get(name)).toBeNull();
    }
  });

  it("rejects a body over the size limit with 413 and does not call Outline", async () => {
    const outline = fakeOutline({});
    const app = createApp({ ...testConfig, maxBodyBytes: 1024 }, { fetch: outline.fetch });
    const response = await app.fetch(mcpRequest("tools/call", { text: "a".repeat(5000) }, { token: "tok", path: "/mcp0" }));
    expect(response.status).toBe(413);
    expect(outline.calls).toHaveLength(0);
  });

  it("passes the abort signal of the request to the upstream call", async () => {
    const outline = fakeOutline({ "/mcp": () => jsonResponse(200, { ok: 1 }) });
    const controller = new AbortController();
    const request = new Request("https://outline.example.com/mcp0", { method: "POST", body: "{}", signal: controller.signal });
    await createApp(testConfig, { fetch: outline.fetch }).fetch(request);
    expect(outline.calls[0]!.signal?.aborted).toBe(false);
    controller.abort();
    expect(outline.calls[0]!.signal?.aborted).toBe(true);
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
