import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { Authenticator, bearerChallenge, bearerToken, type AuthUser } from "./auth.js";
import type { Config } from "./config.js";
import { OutlineApiError, OutlineClient, type FetchLike } from "./outline/client.js";
import { Workspace } from "./outline/workspace.js";
import { createMcpServer } from "./server.js";

export interface AppOptions {
  /** Used for all calls to Outline. Tests replace it. */
  fetch?: FetchLike;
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

function rpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null }, headers);
}

/**
 * Builds the HTTP application as a web-standard `fetch` function.
 *
 * Routes:
 * - `<mcpPath>`: this MCP server. The bearer token is checked with Outline, then used for all API calls.
 * - `/.well-known/oauth-protected-resource<mcpPath>`: the OAuth metadata of this server, with Outline as the authorization server.
 * - `/healthz`: liveness check.
 */
export function createApp(config: Config, options: AppOptions = {}): App {
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const authenticator = new Authenticator(config, { fetch: fetchImpl });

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

  async function serveMcp(request: Request): Promise<Response> {
    const rejected = rejectOrigin(request);
    if (rejected) {
      return rejected;
    }
    if (request.method !== "POST") {
      return json(405, { error: "Method not allowed. Use POST for MCP requests." }, { allow: "POST" });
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
    close: () => handler.close(),
  };
}
