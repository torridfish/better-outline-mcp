import { describe, expect, it, vi } from "vitest";
import { OutlineApiError, OutlineClient } from "../src/outline/client.js";
import { fakeOutline, jsonResponse, testConfig } from "./helpers.js";

describe("OutlineClient.post", () => {
  it("sends the token, JSON body and forwarding headers to the internal URL", async () => {
    const outline = fakeOutline({ "/api/documents.info": () => ({ id: "x" }) });
    const client = new OutlineClient(testConfig, "tok", { fetch: outline.fetch });

    const result = await client.post("documents.info", { id: "MUGzqqut4E" });

    expect(result.data).toEqual({ id: "x" });
    expect(outline.calls).toHaveLength(1);
    const call = outline.calls[0]!;
    expect(call.url).toBe("http://outline:3000/api/documents.info");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual({ id: "MUGzqqut4E" });
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(call.headers["x-forwarded-proto"]).toBe("https");
    expect(call.headers["x-forwarded-host"]).toBe("outline.example.com");
  });

  it("sends no forwarding headers when the internal URL is the public URL", async () => {
    const outline = fakeOutline({ "/api/auth.info": () => ({}) });
    const config = { publicUrl: "https://outline.example.com", internalUrl: "https://outline.example.com" };
    await new OutlineClient(config, "tok", { fetch: outline.fetch }).post("auth.info");
    expect(outline.calls[0]!.headers).not.toHaveProperty("x-forwarded-proto");
    expect(outline.calls[0]!.headers).not.toHaveProperty("x-forwarded-host");
  });

  it("returns pagination", async () => {
    const outline = fakeOutline({
      "/api/documents.list": () => jsonResponse(200, { data: [1], pagination: { limit: 25, offset: 0, total: 40 } }),
    });
    const result = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).post<number[]>("documents.list");
    expect(result.pagination).toEqual({ limit: 25, offset: 0, total: 40 });
  });

  it("converts an Outline error body into OutlineApiError", async () => {
    const outline = fakeOutline({
      "/api/documents.info": () => jsonResponse(404, { ok: false, error: "not_found", status: 404, message: "Document not found" }),
    });
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).post("documents.info").catch((e) => e);
    expect(error).toBeInstanceOf(OutlineApiError);
    expect(error).toMatchObject({ endpoint: "documents.info", status: 404, code: "not_found", message: "Document not found" });
  });

  it("handles an error response that is not JSON", async () => {
    const outline = fakeOutline({ "/api/x": () => new Response("<html>Bad gateway</html>", { status: 502 }) });
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 502, code: "http_502", message: "Outline returned HTTP 502" });
  });

  it("rejects a 200 response that is not JSON", async () => {
    const outline = fakeOutline({ "/api/x": () => new Response("<html></html>", { status: 200 }) });
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).post("x").catch((e) => e);
    expect(error).toMatchObject({ code: "invalid_response" });
  });

  it("does not follow redirects", async () => {
    const outline = fakeOutline({ "/api/x": () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }) });
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 302 });
    expect(outline.calls).toHaveLength(1);
  });

  it("waits for Retry-After and retries after HTTP 429", async () => {
    let n = 0;
    const outline = fakeOutline({
      "/api/x": () => (++n < 3 ? jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "2" }) : { ok: 1 }),
    });
    const sleep = vi.fn(async () => {});
    const result = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep }).post("x");
    expect(result.data).toEqual({ ok: 1 });
    expect(sleep.mock.calls).toEqual([[2000], [2000]]);
    expect(outline.calls).toHaveLength(3);
  });

  it("stops after maxRetries", async () => {
    const outline = fakeOutline({ "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }) });
    const sleep = vi.fn(async () => {});
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep, maxRetries: 1 }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 429 });
    expect(outline.calls).toHaveLength(2);
    expect(sleep.mock.calls).toEqual([[1000]]);
  });

  it("does not wait when Retry-After is longer than the limit", async () => {
    const outline = fakeOutline({ "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "60" }) });
    const sleep = vi.fn(async () => {});
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 429 });
    expect(sleep).not.toHaveBeenCalled();
    expect(outline.calls).toHaveLength(1);
  });
});

describe("OutlineClient.list", () => {
  it("reads pages until a short page", async () => {
    const all = Array.from({ length: 230 }, (_, i) => i);
    const outline = fakeOutline({ "/api/users.list": (body) => all.slice(body.offset, body.offset + body.limit) });
    const items = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).list<number>("users.list", { query: "a" });
    expect(items).toEqual(all);
    expect(outline.calls.map((c) => c.body)).toEqual([
      { query: "a", limit: 100, offset: 0 },
      { query: "a", limit: 100, offset: 100 },
      { query: "a", limit: 100, offset: 200 },
    ]);
  });

  it("stops at max", async () => {
    const outline = fakeOutline({ "/api/users.list": (body) => Array.from({ length: body.limit }, (_, i) => body.offset + i) });
    const items = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).list<number>("users.list", {}, 150);
    expect(items).toHaveLength(150);
    expect(outline.calls).toHaveLength(2);
  });
});
