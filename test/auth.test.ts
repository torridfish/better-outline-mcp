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
    });
    expect(outline.calls[0]!.headers.authorization).toBe("Bearer good");
  });

  it.each([401, 403])("returns undefined when Outline answers %i", async (status) => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(status, { error: "authentication_required", message: "no" }) });
    expect(await new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("bad")).toBeUndefined();
  });

  it("throws when Outline cannot answer, and does not retry", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => jsonResponse(503, { error: "unavailable", message: "down" }) });
    await expect(new Authenticator(testConfig, { fetch: outline.fetch }).authenticate("tok")).rejects.toMatchObject({ status: 503 });
    expect(outline.calls).toHaveLength(1);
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
