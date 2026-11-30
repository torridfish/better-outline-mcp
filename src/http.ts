import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { App } from "./app.js";

/**
 * The body of a node:http request as a web stream that does nothing until the first read.
 * `onFirstRead` runs one time, immediately before the first bytes are requested.
 */
function lazyBody(req: IncomingMessage, onFirstRead: () => void): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!reader) {
          onFirstRead();
          reader = (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>).getReader();
        }
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
      cancel(reason) {
        return reader?.cancel(reason);
      },
    },
    // No read ahead: the first read of the app is the first read of the request.
    { highWaterMark: 0 },
  );
}

/**
 * Converts a node:http request into a web-standard Request.
 * The body is streamed, so that the app can reject a request (wrong path, no token) without reading it.
 *
 * @param onFirstRead runs immediately before the app reads the first bytes of the body.
 * @returns undefined when the request target is not a path on this origin.
 */
export function toWebRequest(req: IncomingMessage, publicUrl: string, signal: AbortSignal, onFirstRead: () => void = () => {}): Request | undefined {
  const target = req.url ?? "/";
  // Only origin-form targets ("/path?query"). "//host/path" would replace the origin, and
  // absolute-form targets are for forward proxies.
  if (!target.startsWith("/") || target.startsWith("//")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(target, publicUrl);
  } catch {
    return undefined;
  }
  if (url.origin !== new URL(publicUrl).origin) {
    return undefined;
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? ""]) {
      headers.append(key, item);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(url, {
    method: req.method,
    headers,
    signal,
    ...(hasBody ? { body: lazyBody(req, onFirstRead), duplex: "half" } : {}),
  } as RequestInit);
}

async function send(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.appendHeader(key, value));
  // The app answered without reading the whole request body (for example 401 or 413).
  // The connection cannot be reused, because the rest of the body is still on it.
  if (!req.complete) {
    res.setHeader("connection", "close");
  }
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), res);
}

function sendPlain(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("connection", "close");
  res.end(JSON.stringify({ error: message }));
}

/**
 * Creates the node:http request listener for an app.
 *
 * @param expectsContinue true for a request with `Expect: 100-continue` (the "checkContinue" event). The client
 *   then waits for "100 Continue" before it sends the body. The listener sends that only when the app starts to
 *   read the body, so that a request that the app refuses (for example an upload without a valid ticket) gets its
 *   answer before the client sends a large file.
 */
export function createListener(app: App, publicUrl: string, expectsContinue = false): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    // When the client disconnects, stop the work for this request: the tool calls to Outline.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    void (async () => {
      const request = toWebRequest(req, publicUrl, controller.signal, () => {
        if (expectsContinue && !res.headersSent) {
          res.writeContinue();
        }
      });
      if (!request) {
        sendPlain(res, 400, "Bad request target");
        return;
      }
      try {
        await send(req, res, await app.fetch(request));
      } catch (error) {
        if (controller.signal.aborted) {
          // The client went away. There is nobody to answer.
          res.destroy();
          return;
        }
        console.error("Request failed:", error);
        sendPlain(res, 500, "Internal server error");
      }
    })();
  };
}

export interface RunningServer {
  server: Server;
  /** Stops accepting connections, ends open exchanges, and resolves when the server is closed. */
  shutdown: (graceMs?: number) => Promise<void>;
}

export function startServer(app: App, publicUrl: string, port: number, host?: string): Promise<RunningServer> {
  const server = createServer(createListener(app, publicUrl));
  // Without this listener, node:http answers "100 Continue" itself, before the app sees the request.
  server.on("checkContinue", createListener(app, publicUrl, true));
  let closing: Promise<void> | undefined;

  const shutdown = (graceMs = 5_000): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      // After the grace time, drop the connections that are still open (for example a stream that never ends).
      const timer = setTimeout(() => server.closeAllConnections(), graceMs);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeIdleConnections();
      // Ends open MCP exchanges, so that their connections can close.
      void app.close().catch((error: unknown) => console.error("Closing the MCP handler failed:", error));
    });
    return closing;
  };

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve({ server, shutdown });
    });
  });
}
