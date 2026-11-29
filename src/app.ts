import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { Authenticator, bearerChallenge, bearerToken, type AuthUser } from "./auth.js";
import type { Config } from "./config.js";
import { OutlineApiError, OutlineClient, type FetchLike } from "./outline/client.js";
import { createMcpServer } from "./server.js";

export interface AppOptions {
  /** Used for all calls to Outline. Tests replace it. */
  fetch?: FetchLike;
}

export interface App {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function rpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

/**
 * Builds the HTTP application as a web-standard `fetch` function.
 *
 * Routes:
 * - `<mcpPath>`: this MCP server. The bearer token is checked with Outline, then used for all API calls.
 * - `<legacyPath>`: a transparent proxy to the MCP server that is built into Outline (`/mcp` on the internal URL).
 * - `/.well-known/oauth-protected-resource<legacyPath>`: OAuth metadata for the legacy path.
 *   The metadata for `<mcpPath>` is served by Outline itself when `mcpPath` is "/mcp".
 * - `/.well-known/oauth-protected-resource<mcpPath>`: also served here, so that a non-default `mcpPath` works.
 * - `/healthz`: liveness check.
 */
export function createApp(config: Config, options: AppOptions = {}): App {
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const authenticator = new Authenticator(config, { fetch: fetchImpl });

  const handler: McpHttpHandler = createMcpHandler(
    ({ authInfo }) => {
      const user = authInfo?.extra?.user as AuthUser | undefined;
      if (!authInfo || !user) {
        throw new Error("MCP request is missing auth info");
      }
      return createMcpServer({
        client: new OutlineClient(config, authInfo.token, { fetch: fetchImpl }),
        user,
        publicUrl: config.publicUrl,
      });
    },
    {
      responseMode: "json",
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

  async function serveMcp(request: Request): Promise<Response> {
    const challenge = { "www-authenticate": bearerChallenge(config, config.mcpPath) };

    // A browser sends Origin. Only the Outline web app itself may call this endpoint from a browser.
    const origin = request.headers.get("origin");
    if (origin && origin !== config.publicUrl) {
      return rpcError(403, `Invalid Origin: ${origin}`);
    }
    if (request.method !== "POST") {
      return json(405, { error: "Method not allowed. Use POST for MCP requests." }, { allow: "POST" });
    }
    const token = bearerToken(request);
    if (!token) {
      return json(401, { ok: false, error: "authentication_required", status: 401, message: "Authentication required" }, challenge);
    }

    let user: AuthUser | undefined;
    try {
      user = await authenticator.authenticate(token);
    } catch (error) {
      const status = error instanceof OutlineApiError && error.status === 429 ? 429 : 502;
      console.error("Token check failed:", error instanceof Error ? error.message : error);
      return rpcError(status, "Outline could not check the access token. Try again later.");
    }
    if (!user) {
      return json(401, { ok: false, error: "authentication_required", status: 401, message: "Invalid or expired access token" }, challenge);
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

  async function proxyLegacy(request: Request, url: URL): Promise<Response> {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      if (!HOP_BY_HOP.has(key.toLowerCase())) {
        headers[key] = value;
      }
    });
    Object.assign(headers, OutlineClient.forwardingHeaders(config));

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    let upstream: Response;
    try {
      upstream = await fetchImpl(`${config.internalUrl}/mcp${url.search}`, {
        method: request.method,
        headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
        redirect: "manual",
      });
    } catch (error) {
      console.error("Legacy MCP proxy failed:", error instanceof Error ? error.message : error);
      return rpcError(502, "The Outline MCP server is not reachable.");
    }

    const responseHeaders = new Headers();
    upstream.headers.forEach((value, key) => {
      const name = key.toLowerCase();
      // fetch already decoded the body, so the original encoding and length do not apply.
      if (HOP_BY_HOP.has(name) || name === "content-encoding") {
        return;
      }
      if (name === "www-authenticate") {
        // Outline points to the metadata for /mcp. The client connected to legacyPath, and
        // RFC 9728 requires the resource in the metadata to match the URL that the client uses.
        value = value.replace("/.well-known/oauth-protected-resource/mcp\"", `/.well-known/oauth-protected-resource${config.legacyPath}"`);
      }
      responseHeaders.append(key, value);
    });
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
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
      if (config.legacyPath && path === config.legacyPath) {
        return proxyLegacy(request, url);
      }
      const wellKnown = "/.well-known/oauth-protected-resource";
      if (request.method === "GET" && (path === `${wellKnown}${config.mcpPath}` || (config.legacyPath && path === `${wellKnown}${config.legacyPath}`))) {
        return json(200, metadata(path.slice(wellKnown.length)), { "cache-control": "public, max-age=300" });
      }
      return json(404, { error: "Not found" });
    },
    close: () => handler.close(),
  };
}
