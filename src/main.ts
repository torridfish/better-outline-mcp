import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new RangeError("Request body is too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function toWebRequest(req: IncomingMessage, body: Buffer | undefined, publicUrl: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? ""]) {
      headers.append(key, item);
    }
  }
  return new Request(new URL(req.url ?? "/", publicUrl), {
    method: req.method,
    headers,
    body: body && body.length > 0 ? new Uint8Array(body) : undefined,
  });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.appendHeader(key, value));
  if (!response.body) {
    res.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream)
      .on("error", reject)
      .pipe(res)
      .on("finish", resolve)
      .on("error", reject);
  });
}

const config = loadConfig();
const app = createApp(config);

const server = createServer((req, res) => {
  void (async () => {
    try {
      const body = await readBody(req);
      await send(res, await app.fetch(toWebRequest(req, body, config.publicUrl)));
    } catch (error) {
      console.error("Request failed:", error);
      if (!res.headersSent) {
        res.statusCode = error instanceof RangeError ? 413 : 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: error instanceof RangeError ? "Request body is too large" : "Internal server error" }));
      } else {
        res.destroy();
      }
    }
  })();
});

server.listen(config.port, () => {
  console.log(`better-outline-mcp listening on :${config.port}`);
  console.log(`  ${config.mcpPath} -> this server, Outline API at ${config.internalUrl}`);
  if (config.legacyPath) {
    console.log(`  ${config.legacyPath} -> ${config.internalUrl}/mcp (built-in Outline MCP)`);
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void app.close().finally(() => process.exit(0)));
  });
}
