import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { startServer, type RunningServer } from "../src/http.js";

const publicUrl = "https://outline.example.com";
let running: RunningServer | undefined;

async function start(fetch: App["fetch"], close: App["close"] = async () => {}): Promise<number> {
  running = await startServer({ fetch, close }, publicUrl, 0, "127.0.0.1");
  return (running.server.address() as AddressInfo).port;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.shutdown(50);
  running = undefined;
});

/** Sends raw bytes and returns everything that the server answers until it closes the connection. */
function raw(port: number, data: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.on("close", () => resolve(received));
    socket.on("error", reject);
    socket.write(data);
  });
}

describe("node:http adapter", () => {
  it("passes method, URL on the public origin, headers and body to the app, and returns the response", async () => {
    let seen: { url: string; method: string; header: string | null; body: string } | undefined;
    const port = await start(async (request) => {
      seen = { url: request.url, method: request.method, header: request.headers.get("x-test"), body: await request.text() };
      return new Response("created", { status: 201, headers: { "x-reply": "yes" } });
    });
    const response = await fetch(`http://127.0.0.1:${port}/mcp?a=1`, { method: "POST", headers: { "x-test": "v" }, body: "payload" });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-reply")).toBe("yes");
    expect(await response.text()).toBe("created");
    expect(seen).toEqual({ url: "https://outline.example.com/mcp?a=1", method: "POST", header: "v", body: "payload" });
  });

  it("gives a GET request no body", async () => {
    let body: ReadableStream | null | undefined;
    const port = await start(async (request) => {
      body = request.body;
      return new Response(null, { status: 204 });
    });
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(204);
    expect(body).toBeNull();
  });

  it.each(["GET //evil.example/mcp HTTP/1.1", "GET http://evil.example/mcp HTTP/1.1", "GET // HTTP/1.1"])("answers 400 to the request line %j", async (line) => {
    const app = vi.fn(async () => new Response("ok"));
    const port = await start(app);
    const answer = await raw(port, `${line}\r\nHost: x\r\n\r\n`);
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(app).not.toHaveBeenCalled();
  });

  it("closes the connection when the app answers without reading the body", async () => {
    const port = await start(async () => new Response("no", { status: 401 }));
    // Content-Length promises 1000 bytes; only the headers are sent.
    const answer = await raw(port, "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n");
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect(answer.toLowerCase()).toContain("connection: close");
  });

  it("does not buffer the body before the app runs", async () => {
    let called = false;
    const port = await start(async () => {
      called = true;
      return new Response("no", { status: 401 });
    });
    const answer = await raw(port, "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 50000000\r\n\r\npartial");
    expect(called).toBe(true);
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
  });

  it("does not send 100 Continue when the app answers without reading the body", async () => {
    const port = await start(async () => new Response("no", { status: 401 }));
    const answer = await raw(port, "PUT /mcp HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 50000000\r\n\r\n");
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect(answer).not.toContain("100 Continue");
    expect(answer.toLowerCase()).toContain("connection: close");
  });

  it("sends 100 Continue when the app starts to read the body, and then gives the body to the app", async () => {
    const port = await start(async (request) => new Response(`got ${await request.text()}`, { status: 200, headers: { connection: "close" } }));
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let received = "";
      let sent = false;
      socket.on("data", (chunk) => {
        received += chunk.toString();
        // As curl does: the body follows only after the server said that it may come.
        if (!sent && received.includes("100 Continue")) {
          sent = true;
          socket.write("hello");
        }
      });
      socket.on("close", () => resolve(received));
      socket.on("error", reject);
      socket.write("PUT /mcp HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n");
    });
    expect(answer).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
    expect(answer).toContain("got hello");
  });

  it("answers 500 when the app throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const port = await start(async () => {
      throw new Error("boom");
    });
    const response = await fetch(`http://127.0.0.1:${port}/mcp`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
  });

  it("aborts the request signal and cancels the response stream when the client disconnects", async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const port = await start(async (request) => {
      signal = request.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });

    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/stream", method: "GET" }, resolve).on("error", reject).end();
    });
    await new Promise((resolve) => response.once("data", resolve));
    expect(signal?.aborted).toBe(false);
    response.destroy();

    await vi.waitFor(() => {
      expect(signal?.aborted).toBe(true);
      expect(cancelled).toBe(true);
    });
  });
});

describe("shutdown", () => {
  it("closes the app and resolves while a stream is still open", async () => {
    const appClose = vi.fn(async () => {});
    const port = await start(
      async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("data: 1\n\n")) })),
      appClose,
    );
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port, path: "/stream", method: "GET" }, resolve).on("error", reject).end();
    });
    response.on("error", () => {});
    await new Promise((resolve) => response.once("data", resolve));

    const started = Date.now();
    await running!.shutdown(100);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(appClose).toHaveBeenCalledTimes(1);
    expect(running!.server.listening).toBe(false);
  });

  it("runs once when it is called twice", async () => {
    const appClose = vi.fn(async () => {});
    await start(async () => new Response("ok"), appClose);
    const first = running!.shutdown(50);
    const second = running!.shutdown(50);
    expect(second).toBe(first);
    await first;
    expect(appClose).toHaveBeenCalledTimes(1);
  });
});
