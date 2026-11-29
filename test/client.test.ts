import { describe, expect, it, vi } from "vitest";
import { abortableSleep, OutlineApiError, OutlineClient, retryAfterSeconds, UnsupportedTypeError } from "../src/outline/client.js";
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
    expect(outline.calls[0]!.redirect).toBe("manual");
  });

  it("waits for Retry-After and retries after HTTP 429", async () => {
    let n = 0;
    const outline = fakeOutline({
      "/api/x": () => (++n < 3 ? jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "2" }) : { ok: 1 }),
    });
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const result = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep }).post("x");
    expect(result.data).toEqual({ ok: 1 });
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([2000, 2000]);
    expect(outline.calls).toHaveLength(3);
  });

  it("stops after maxRetries", async () => {
    const outline = fakeOutline({ "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }) });
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep, maxRetries: 1 }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 429 });
    expect(outline.calls).toHaveLength(2);
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([1000]);
  });

  it("does not wait when Retry-After is longer than the limit", async () => {
    const outline = fakeOutline({ "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "60" }) });
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 429 });
    expect(sleep).not.toHaveBeenCalled();
    expect(outline.calls).toHaveLength(1);
  });
});

describe("OutlineClient.post options", () => {
  it("reads Retry-After as an HTTP date", async () => {
    let n = 0;
    const now = Date.parse("2026-11-29T05:00:00Z");
    const outline = fakeOutline({
      "/api/x": () => (++n < 2 ? jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }, { "retry-after": "Sun, 29 Nov 2026 05:00:03 GMT" }) : { ok: 1 }),
    });
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep, now: () => now }).post("x");
    expect(sleep.mock.calls.map((call) => call[0])).toEqual([3000]);
  });

  it("does not retry when the Retry-After date is later than the limit", async () => {
    const now = Date.parse("2026-11-29T05:00:00Z");
    const outline = fakeOutline({
      "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }, { "retry-after": "Sun, 29 Nov 2026 05:10:00 GMT" }),
    });
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch, sleep, now: () => now }).post("x").catch((e) => e);
    expect(error).toMatchObject({ status: 429, retryAfterSeconds: 600 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("calls onUnauthorized for 401 only", async () => {
    const onUnauthorized = vi.fn();
    const outline = fakeOutline({
      "/api/a": () => jsonResponse(401, { error: "authentication_required", message: "no" }),
      "/api/b": () => jsonResponse(403, { error: "authorization_error", message: "no" }),
    });
    const client = new OutlineClient(testConfig, "tok", { fetch: outline.fetch, onUnauthorized });
    await client.post("b").catch(() => {});
    expect(onUnauthorized).not.toHaveBeenCalled();
    await client.post("a").catch(() => {});
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("aborts a call that is slower than the time limit", async () => {
    const fetch = (_input: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const error = await new OutlineClient(testConfig, "tok", { fetch, timeoutMs: 20 }).post("x").catch((e) => e);
    expect(error.name).toBe("TimeoutError");
  });

  it("aborts a call when the given signal aborts", async () => {
    const controller = new AbortController();
    const fetch = (_input: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    const pending = new OutlineClient(testConfig, "tok", { fetch, signal: controller.signal }).post("x").catch((e) => e);
    controller.abort(new Error("client went away"));
    expect((await pending).message).toBe("client went away");
  });
});

describe("abortableSleep", () => {
  it("resolves after the time", async () => {
    await expect(abortableSleep(5)).resolves.toBeUndefined();
  });

  it("rejects at once when the signal aborts during the wait", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = abortableSleep(10_000, controller.signal).catch((e) => e);
    controller.abort(new Error("gone"));
    expect((await pending).message).toBe("gone");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("rejects without a wait when the signal is already aborted", async () => {
    await expect(abortableSleep(10_000, AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
  });

  it("stops the wait between retries when the client disconnects", async () => {
    const controller = new AbortController();
    const outline = fakeOutline({ "/api/x": () => jsonResponse(429, { error: "rate_limit_exceeded", message: "slow" }, { "retry-after": "5" }) });
    const pending = new OutlineClient(testConfig, "tok", { fetch: outline.fetch, signal: controller.signal }).post("x").catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error("client went away"));
    expect((await pending).message).toBe("client went away");
    expect(outline.calls).toHaveLength(1);
  });
});

describe("retryAfterSeconds", () => {
  const now = Date.parse("2026-11-29T05:00:00Z");
  it.each([
    [null, undefined],
    ["", undefined],
    ["5", 5],
    [" 0 ", 0],
    ["Sun, 29 Nov 2026 05:00:30 GMT", 30],
    ["Sun, 29 Nov 2026 04:00:00 GMT", 0],
    ["soon", undefined],
    ["-5", undefined],
  ])("reads %j", (header, expected) => {
    expect(retryAfterSeconds(header, now)).toBe(expected);
  });
});

describe("OutlineClient.download", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const file = (headers: Record<string, string> = {}) => () => new Response(bytes, { status: 200, headers: { "content-type": "image/PNG; x=1", ...headers } });

  it("follows the redirect to local storage on the internal URL, without the token", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("https://outline.example.com/api/files.get?sig=abc"), "/api/files.get": file() });
    const result = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100);
    expect(result).toEqual({ bytes, mimeType: "image/png" });
    expect(outline.calls[0]).toMatchObject({ url: "http://outline:3000/api/attachments.redirect", method: "POST", body: { id }, redirect: "manual" });
    expect(outline.calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(outline.calls[1]).toMatchObject({ url: "http://outline:3000/api/files.get?sig=abc", method: "GET", redirect: "manual" });
    expect(outline.calls[1]!.headers).not.toHaveProperty("authorization");
    expect(outline.calls[1]!.headers["x-forwarded-proto"]).toBe("https");
  });

  it("follows the redirect to a storage service over HTTPS, without the token and without forwarding headers", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("https://bucket.s3.example.com/key?X-Amz-Signature=abc"), "/key": file() });
    await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100);
    expect(outline.calls[1]!.url).toBe("https://bucket.s3.example.com/key?X-Amz-Signature=abc");
    expect(outline.calls[1]!.headers).toEqual({});
  });

  it("refuses a redirect to a URL that is not HTTPS", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("http://169.254.169.254/latest/meta-data") });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).rejects.toMatchObject({ code: "invalid_response" });
    expect(outline.calls).toHaveLength(1);
  });

  it("stops after 3 redirects", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("/api/files.get"), "/api/files.get": redirect("/api/files.get") });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).rejects.toMatchObject({ status: 302 });
    expect(outline.calls).toHaveLength(4);
  });

  it("refuses a redirect without a location", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": () => new Response(null, { status: 302 }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("resolves a relative redirect of the storage against the storage URL, never against Outline", async () => {
    const outline = fakeOutline({
      "/api/attachments.redirect": redirect("https://bucket.s3.example.com/a/b.png"),
      "/a/b.png": redirect("/internal-path"),
      "/internal-path": file(),
    });
    await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100);
    expect(outline.calls.map((call) => call.url)).toEqual([
      "http://outline:3000/api/attachments.redirect",
      "https://bucket.s3.example.com/a/b.png",
      "https://bucket.s3.example.com/internal-path",
    ]);
  });

  it("does not use the internal URL after the chain left Outline, also when the storage redirects to the Outline origin", async () => {
    const outline = fakeOutline({
      "/api/attachments.redirect": redirect("https://bucket.s3.example.com/x"),
      "/x": redirect("https://outline.example.com/api/files.get?sig=1"),
      "/api/files.get": file(),
    });
    await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100);
    expect(outline.calls[2]!.url).toBe("https://outline.example.com/api/files.get?sig=1");
    expect(outline.calls[2]!.headers).toEqual({});
  });

  it("does not follow a 3xx status that is not a redirect", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": () => new Response(null, { status: 304, headers: { location: "/x" } }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).rejects.toMatchObject({ status: 304 });
    expect(outline.calls).toHaveLength(1);
  });

  it("refuses a malformed redirect location with an API error", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("http://[bad") });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("does not call onUnauthorized when the storage answers 401", async () => {
    const onUnauthorized = vi.fn();
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("https://bucket.s3.example.com/f.png"), "/f.png": () => new Response("expired", { status: 401 }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch, onUnauthorized }).download(id, 100)).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("refuses a type that is not allowed without reading the body", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("/api/files.get"), "/api/files.get": file({ "content-type": "application/pdf" }) });
    const error = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100, new Set(["image/png"])).catch((e) => e);
    expect(error).toBeInstanceOf(UnsupportedTypeError);
    expect(error.mimeType).toBe("application/pdf");
  });

  it("reports an error status, and calls onUnauthorized for 401", async () => {
    const onUnauthorized = vi.fn();
    const outline = fakeOutline({ "/api/attachments.redirect": () => jsonResponse(401, { error: "authentication_required" }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch, onUnauthorized }).download(id, 100)).rejects.toMatchObject({ status: 401, endpoint: "attachments.redirect" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("refuses a file that declares a size over the limit, before reading it", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("/api/files.get"), "/api/files.get": file({ "content-length": "5000000" }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 2 * 1024 * 1024)).rejects.toThrow("the file is larger than 2 MB");
  });

  it("stops reading a file that is larger than the limit without declaring it", async () => {
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("/api/files.get"), "/api/files.get": () => new Response(big, { status: 200 }) });
    await expect(new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 1024 * 1024)).rejects.toThrow("the file is larger than 1 MB");
  });

  it("names the type application/octet-stream when the storage sends none", async () => {
    const outline = fakeOutline({ "/api/attachments.redirect": redirect("/api/files.get"), "/api/files.get": () => new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200 }) });
    expect(await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).download(id, 100)).toEqual({ bytes: new Uint8Array(0), mimeType: "application/octet-stream" });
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
    expect(outline.calls.map((c) => c.body)).toEqual([
      { limit: 100, offset: 0 },
      { limit: 50, offset: 100 },
    ]);
  });

  it("does not ask for more items than max", async () => {
    const outline = fakeOutline({ "/api/users.list": (body) => Array.from({ length: body.limit }, (_, i) => i) });
    await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).list<number>("users.list", {}, 10);
    expect(outline.calls.map((c) => c.body)).toEqual([{ limit: 10, offset: 0 }]);
  });

  it("stops at the reported total without an empty last call", async () => {
    const all = Array.from({ length: 200 }, (_, i) => i);
    const outline = fakeOutline({
      "/api/users.list": (body) =>
        jsonResponse(200, { data: all.slice(body.offset, body.offset + body.limit), pagination: { limit: body.limit, offset: body.offset, total: 200 } }),
    });
    const items = await new OutlineClient(testConfig, "tok", { fetch: outline.fetch }).list<number>("users.list");
    expect(items).toHaveLength(200);
    expect(outline.calls).toHaveLength(2);
  });
});
