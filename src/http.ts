import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { App } from "./app.js";

/**
 * Converts a node:http request into a web-standard Request.
 * The body is streamed, so that the app can reject a request (wrong path, no token) without reading it.
 *
 * @returns undefined when the request target is not a path on this origin.
 */
export function toWebRequest(req: IncomingMessage, publicUrl: string, signal: AbortSignal): Request | undefined {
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
    ...(hasBody ? { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>, duplex: "half" } : {}),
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

/** Creates the node:http request listener for an app. */
export function createListener(app: App, publicUrl: string): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    // When the client disconnects, stop the work for this request: the tool calls to Outline
    // and the upstream response of the legacy proxy.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    void (async () => {
      const request = toWebRequest(req, publicUrl, controller.signal);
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
