import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { Authenticator, bearerChallenge, bearerToken, type AuthUser } from "./auth.js";
import type { Config } from "./config.js";
import { OutlineApiError, OutlineClient, type FetchLike } from "./outline/client.js";
import { Workspace } from "./outline/workspace.js";
import { createMcpServer } from "./server.js";
import { plural } from "./tools/format.js";
import { describeError } from "./tools/result.js";
import { sizeLimit, uploadedMessage } from "./tools/upload-attachment.js";
import { UPLOAD_TICKET_HEADER, UploadTickets, type UploadGrant } from "./uploads.js";

export interface AppOptions {
  /** Used for all calls to Outline. Tests replace it. */
  fetch?: FetchLike;
  /** The clock for the expiry of upload tickets. Tests replace it. */
  now?: () => number;
  /** Longest time without new bytes of an upload, in milliseconds. Tests replace it. */
  uploadIdleTimeoutMs?: number;
}

export interface App {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/** A plain text answer for the upload: the caller is a command line tool, and an agent reads its output. */
function text(status: number, message: string): Response {
  return new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** Longest time without new bytes of an upload, in milliseconds. A client that stops must not hold an upload slot. */
const UPLOAD_IDLE_TIMEOUT_MS = 30_000;

/**
 * Reads a request body of a known length into one buffer.
 * @returns the bytes, "mismatch" when the body does not have exactly `length` bytes, or "stalled" when no bytes arrived for `idleMs`.
 */
export async function readExactly(body: ReadableStream<Uint8Array> | null, length: number, idleMs: number): Promise<Uint8Array | "mismatch" | "stalled"> {
  if (!body) {
    return "mismatch";
  }
  const reader = body.getReader();
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<"stalled">((resolve) => {
      timer = setTimeout(() => resolve("stalled"), idleMs);
    });
    let chunk: ReadableStreamReadResult<Uint8Array> | "stalled";
    try {
      chunk = await Promise.race([reader.read(), stalled]);
    } finally {
      clearTimeout(timer);
    }
    if (chunk === "stalled") {
      void reader.cancel().catch(() => undefined);
      return "stalled";
    }
    if (chunk.done) {
      return offset === length ? bytes : "mismatch";
    }
    if (offset + chunk.value.byteLength > length) {
      void reader.cancel().catch(() => undefined);
      return "mismatch";
    }
    bytes.set(chunk.value, offset);
    offset += chunk.value.byteLength;
  }
}

function rpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

/**
 * Builds the HTTP application as a web-standard `fetch` function.
 *
 * Routes:
 * - `POST <mcpPath>`: this MCP server. The bearer token is checked with Outline, then used for all API calls.
 * - `PUT <mcpPath>`: a file for an upload ticket that the upload_attachment tool issued. The ticket is the credential.
 *   The upload uses the MCP path, so that the reverse proxy needs no other rule.
 * - `/.well-known/oauth-protected-resource<mcpPath>`: the OAuth metadata of this server, with Outline as the authorization server.
 * - `/healthz`: liveness check.
 */
export function createApp(config: Config, options: AppOptions = {}): App {
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const authenticator = new Authenticator(config, { fetch: fetchImpl });
  const tickets = new UploadTickets({ now: options.now });
  // A file is in memory while it goes to Outline, so only a few uploads run at the same time,
  // and one user cannot use all of them.
  const maxActiveUploads = 2;
  const activeUploads = new Set<string>();

  const handler: McpHttpHandler = createMcpHandler(
    ({ authInfo, requestInfo }) => {
      const user = authInfo?.extra?.user as AuthUser | undefined;
      if (!authInfo || !user) {
        throw new Error("MCP request is missing auth info");
      }
      const token = authInfo.token;
      const client = new OutlineClient(config, token, {
        fetch: fetchImpl,
        signal: requestInfo?.signal,
        // The next request with this token is checked again, and gets a 401 that starts a token refresh.
        onUnauthorized: () => authenticator.invalidate(token),
      });
      return createMcpServer({
        client,
        workspace: new Workspace(client),
        user,
        publicUrl: config.publicUrl,
        uploads: {
          url: `${config.publicUrl}${config.mcpPath}`,
          maxBytes: config.maxUploadBytes,
          ttlMs: tickets.ttlMs,
          issue: (target) => tickets.issue({ ...target, token, userId: user.id }),
        },
      });
    },
    {
      responseMode: "json",
      maxRequestBodySize: config.maxBodyBytes,
      onerror: (error) => {
        if (!error.message.includes("Unsupported protocol version")) {
          console.warn("MCP transport error:", error.message);
        }
      },
    },
  );

  const metadata = (path: string) => ({
    resource: `${config.publicUrl}${path}`,
    resource_name: "Outline",
    authorization_servers: [config.publicUrl],
    scopes_supported: ["read", "write"],
    bearer_methods_supported: ["header"],
  });

  /**
   * A browser sends Origin. Only the Outline web app itself may call the MCP paths from a browser.
   * @returns a 403 response for another origin, or undefined when the request may continue.
   */
  function rejectOrigin(request: Request): Response | undefined {
    const origin = request.headers.get("origin");
    return origin && origin !== config.publicUrl ? rpcError(403, `Invalid Origin: ${origin}`) : undefined;
  }

  /** Stores the file of one upload ticket in Outline, as the user who asked for the ticket. */
  async function serveUpload(request: Request): Promise<Response> {
    const again = "Call upload_attachment again to get a new command.";
    const ticket = request.headers.get(UPLOAD_TICKET_HEADER)?.trim();
    // All checks of the ticket and the size come before the body is read.
    const valid = ticket ? tickets.peek(ticket) : undefined;
    if (!ticket || !valid) {
      return text(401, `Upload refused: the upload ticket is missing, not valid, already used, or expired. ${again}`);
    }
    const declared = request.headers.get("content-length");
    const length = declared !== null && /^\d+$/.test(declared) ? Number(declared) : undefined;
    if (length === undefined) {
      return text(411, "Upload refused: the request has no Content-Length. Send the file with `curl -T <path-of-the-file>`. The ticket is still valid.");
    }
    if (length === 0) {
      return text(400, "Upload refused: the file is empty. The ticket is still valid.");
    }
    if (length > config.maxUploadBytes) {
      return text(
        413,
        `Upload refused: the file has ${plural(length, "byte")}; the limit is ${sizeLimit(config.maxUploadBytes)}. The server admin can raise MAX_UPLOAD_BYTES. The ticket is still valid.`,
      );
    }
    if (activeUploads.has(valid.userId)) {
      return text(503, "Upload refused: another upload of this user is in progress. Uploads run one at a time: run the same command again when the other upload is complete. The ticket is still valid.");
    }
    if (activeUploads.size >= maxActiveUploads) {
      return text(503, "Upload refused: the server is busy with other uploads. Run the same command again in some seconds. The ticket is still valid.");
    }
    // The ticket works one time: a second request with it is refused, also while this one runs.
    const grant: UploadGrant | undefined = tickets.take(ticket);
    if (!grant) {
      return text(401, `Upload refused: the upload ticket is missing, not valid, already used, or expired. ${again}`);
    }
    activeUploads.add(grant.userId);
    try {
      return await storeUpload(request, grant, length);
    } finally {
      activeUploads.delete(grant.userId);
    }
  }

  async function storeUpload(request: Request, grant: UploadGrant, length: number): Promise<Response> {
    const again = "Call upload_attachment again to get a new command.";
    let bytes: Uint8Array | "mismatch" | "stalled";
    try {
      bytes = await readExactly(request.body, length, options.uploadIdleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS);
    } catch (error) {
      if (request.signal.aborted) {
        throw error;
      }
      bytes = "mismatch";
    }
    if (bytes === "stalled") {
      return text(408, `Upload failed: no data arrived for ${Math.round((options.uploadIdleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS) / 1000)} seconds. ${again}`);
    }
    if (bytes === "mismatch") {
      return text(400, `Upload failed: the size of the data that arrived is not the Content-Length of the request. ${again}`);
    }

    const client = new OutlineClient(config, grant.token, {
      fetch: fetchImpl,
      signal: request.signal,
      onUnauthorized: () => authenticator.invalidate(grant.token),
    });
    try {
      const attachment = await client.uploadAttachment({ name: grant.name, contentType: grant.contentType, bytes, documentId: grant.documentId });
      return text(200, uploadedMessage(attachment, grant.documentLabel));
    } catch (error) {
      if (request.signal.aborted) {
        throw error;
      }
      const status = error instanceof OutlineApiError && error.status >= 400 && error.status < 500 ? error.status : 502;
      return text(status, `Upload failed: ${describeError(error)} ${again}`);
    }
  }

  async function serveMcp(request: Request): Promise<Response> {
    const rejected = rejectOrigin(request);
    if (rejected) {
      return rejected;
    }
    if (request.method === "PUT") {
      return serveUpload(request);
    }
    if (request.method !== "POST") {
      return json(405, { error: "Method not allowed. Use POST for MCP requests." }, { allow: "POST, PUT" });
    }
    const token = bearerToken(request);
    if (!token) {
      return json(
        401,
        { ok: false, error: "authentication_required", status: 401, message: "Authentication required" },
        { "www-authenticate": bearerChallenge(config, config.mcpPath) },
      );
    }

    let user: AuthUser | undefined;
    try {
      user = await authenticator.authenticate(token, request.signal);
    } catch (error) {
      console.error("Token check failed:", error instanceof Error ? error.message : error);
      if (error instanceof OutlineApiError && error.status === 429) {
        const headers: Record<string, string> = error.retryAfterSeconds === undefined ? {} : { "retry-after": String(error.retryAfterSeconds) };
        return rpcError(429, "Outline rate limit reached while checking the access token. Try again later.", headers);
      }
      return rpcError(502, "Outline could not check the access token. Try again later.");
    }
    if (!user) {
      return json(
        401,
        { ok: false, error: "authentication_required", status: 401, message: "Invalid or expired access token" },
        { "www-authenticate": bearerChallenge(config, config.mcpPath, "invalid_token") },
      );
    }
    // The same rule as the built-in Outline MCP server, which answers 404 in this case.
    if (!user.mcpAllowed) {
      return rpcError(403, "MCP access is turned off for this Outline workspace. A workspace admin can turn it on in the Outline settings.");
    }

    try {
      return await handler.fetch(request, {
        authInfo: { token, clientId: "", scopes: [], extra: { user } },
      });
    } catch (error) {
      console.error("MCP request handling failed:", error);
      return rpcError(500, "Internal server error");
    }
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

      if (path === "/healthz") {
        return json(200, { ok: true });
      }
      if (path === config.mcpPath) {
        return serveMcp(request);
      }
      const wellKnown = "/.well-known/oauth-protected-resource";
      if (request.method === "GET" && path === `${wellKnown}${config.mcpPath}`) {
        return json(200, metadata(config.mcpPath), { "cache-control": "public, max-age=300" });
      }
      return json(404, { error: "Not found" });
    },
    close: async () => {
      tickets.clear();
      await handler.close();
    },
  };
}
