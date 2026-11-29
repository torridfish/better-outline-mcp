import { describe, expect, it } from "vitest";
import { Authenticator, bearerChallenge, bearerToken } from "../src/auth.js";
import { authInfo, fakeOutline, jsonResponse, testConfig } from "./helpers.js";

describe("bearerToken", () => {
  const request = (value?: string) => new Request("https://x.example/mcp", { headers: value === undefined ? {} : { authorization: value } });

  it.each([
    ["Bearer abc", "abc"],
    ["bearer abc", "abc"],
    ["Bearer   ol_api_123  ", "ol_api_123"],
  ])("reads %j", (header, token) => {
    expect(bearerToken(request(header))).toBe(token);
  });

  it.each([undefined, "", "Basic abc", "Bearer", "Bearer a b", "abc"])("rejects %j", (header) => {
    expect(bearerToken(request(header))).toBeUndefined();
  });
});

describe("bearerChallenge", () => {
  it("points to the metadata of the given path", () => {
    expect(bearerChallenge(testConfig, "/mcp")).toBe(
      'Bearer resource_metadata="https://outline.example.com/.well-known/oauth-protected-resource/mcp", scope="read write"',
    );
  });

  it("names the error when the request carried a token", () => {
    expect(bearerChallenge(testConfig, "/mcp", "invalid_token")).toBe(
      'Bearer resource_metadata="https://outline.example.com/.well-known/oauth-protected-resource/mcp", scope="read write", error="invalid_token"',
    );
  });
});

describe("Authenticator", () => {
  it("returns the user for a token that Outline accepts", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const user = await new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("good");
    expect(user).toEqual({
      id: authInfo.user.id,
      name: "Test User",
      role: "admin",
      teamId: authInfo.team.id,
      teamName: "Test Team",
      mcpAllowed: true,
    });
    expect(outline.calls[0]!.headers.authorization).toBe("Bearer good");
  });

  it("reads the MCP preference and the guidance of the workspace", async () => {
    const team = (extra: object) => fakeOutline({ "/api/auth.info": () => ({ ...authInfo, team: { ...authInfo.team, ...extra } }) });
    const off = await new Authenticator(testConfig, { fetch: team({ preferences: { mcp: false }, guidanceMCP: "  Write in English.  " }).fetch }).authenticate("a");
    expect(off).toMatchObject({ mcpAllowed: false, guidance: "Write in English." });
    const on = await new Authenticator(testConfig, { fetch: team({ preferences: { membersCanInvite: true }, guidanceMCP: "   " }).fetch }).authenticate("b");
    expect(on).toMatchObject({ mcpAllowed: true });
    expect(on!.guidance).toBeUndefined();
    const explicit = await new Authenticator(testConfig, { fetch: team({ preferences: { mcp: true }, guidanceMCP: null }).fetch }).authenticate("c");
    expect(explicit).toMatchObject({ mcpAllowed: true });
  });

  it.each([401, 403])("returns undefined when Outline answers %i", async (status) => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(status, { error: "authentication_required", message: "no" }) });
    expect(await new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("bad")).toBeUndefined();
  });

  it("throws when Outline cannot answer, and does not retry", async () => {
    // 429 is the only status that the client retries by default.
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }, { "retry-after": "1" }) });
    await expect(new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("tok")).rejects.toMatchObject({ status: 429, retryAfterSeconds: 1 });
    expect(outline.calls).toHaveLength(1);
  });

  it.each([{}, { user: {} }, { user: { id: 5, name: "x" } }, null])("throws when the answer has no user: %j", async (data) => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(200, { data }) });
    await expect(new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("tok")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("passes the abort signal to the Outline call", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const controller = new AbortController();
    await new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("tok", controller.signal);
    expect(outline.calls[0]!.signal?.aborted).toBe(false);
    controller.abort();
    expect(outline.calls[0]!.signal?.aborted).toBe(true);
  });

  it("checks an invalidated token again", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const auth = new Authenticator(testConfig, { fetch: outline.fetch });
    await auth.authenticate("a");
    await auth.authenticate("b");
    auth.invalidate("a");
    await auth.authenticate("b");
    expect(outline.calls).toHaveLength(2);
    await auth.authenticate("a");
    expect(outline.calls).toHaveLength(3);
  });

  it("caches a success per token until the TTL passes", async () => {
    let now = 1_000;
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const auth = new Authenticator(testConfig, { fetch: outline.fetch, ttlMs: 60_000, now: () => now });

    await auth.authenticate("a");
    await auth.authenticate("a");
    expect(outline.calls).toHaveLength(1);

    await auth.authenticate("b");
    expect(outline.calls).toHaveLength(2);

    now += 60_001;
    await auth.authenticate("a");
    expect(outline.calls).toHaveLength(3);
  });

  it("does not cache a rejected token", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(401, { error: "authentication_required", message: "no" }) });
    const auth = new Authenticator(testConfig, { fetch: outline.fetch });
    await auth.authenticate("bad");
    await auth.authenticate("bad");
    expect(outline.calls).toHaveLength(2);
  });

  it("removes the oldest entry when the cache is full", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => authInfo });
    const auth = new Authenticator(testConfig, { fetch: outline.fetch, maxEntries: 2 });
    await auth.authenticate("a");
    await auth.authenticate("b");
    await auth.authenticate("c");
    expect(outline.calls).toHaveLength(3);
    await auth.authenticate("c");
    await auth.authenticate("b");
    expect(outline.calls).toHaveLength(3);
    await auth.authenticate("a");
    expect(outline.calls).toHaveLength(4);
  });
});
