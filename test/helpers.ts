import type { Config } from "../src/config.js";
import type { FetchLike } from "../src/outline/client.js";

export const testConfig: Config = {
  publicUrl: "https://outline.example.com",
  internalUrl: "http://outline:3000",
  mcpPath: "/mcp",
  port: 8787,
  maxBodyBytes: 1024 * 1024,
  maxUploadBytes: 1024 * 1024,
};

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect?: string;
  signal?: AbortSignal | null;
}

export type Route = (body: any, call: RecordedCall) => Response | unknown | Promise<Response | unknown>;

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/**
 * A fake Outline. `routes` maps a URL path (for example "/api/auth.info") to a handler.
 * A handler returns a Response, or a value that becomes the `data` of a 200 response.
 * A call to a path without a route fails the test with a clear message.
 */
export function fakeOutline(routes: Record<string, Route>): { fetch: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    let body: unknown;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init.body instanceof ArrayBuffer || init.body instanceof Uint8Array) {
      body = new TextDecoder().decode(init.body);
    }
    const call: RecordedCall = { url: input, method: init.method ?? "GET", headers, body, redirect: init.redirect, signal: init.signal };
    calls.push(call);
    const route = routes[url.pathname];
    if (!route) {
      throw new Error(`fakeOutline: no route for ${url.pathname}`);
    }
    const result = await route(body, call);
    return result instanceof Response ? result : jsonResponse(200, { data: result });
  };
  return { fetch, calls };
}

export const authInfo = {
  user: { id: "11111111-1111-4111-8111-111111111111", name: "Test User", role: "admin" },
  team: { id: "22222222-2222-4222-8222-222222222222", name: "Test Team" },
};

export function mcpRequest(method: string, params: unknown = {}, init: { token?: string; path?: string; headers?: Record<string, string> } = {}): Request {
  return new Request(`https://outline.example.com${init.path ?? "/mcp"}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(init.token === undefined ? {} : { authorization: `Bearer ${init.token}` }),
      ...init.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

export const initializeParams = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "test-client", version: "0.0.0" },
};

/** Reads one JSON-RPC message from a response that is either JSON or a server-sent event stream. */
export async function readRpc(response: Response): Promise<any> {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = data.at(-1);
    if (last === undefined) {
      throw new Error(`No data line in event stream: ${text}`);
    }
    return JSON.parse(last);
  }
  return JSON.parse(text);
}

export interface ToolCallResult {
  /** The text of all content blocks, joined with a blank line. */
  text: string;
  isError: boolean;
  /** The HTTP status of the MCP response. */
  status: number;
  raw: any;
}

/**
 * Calls one tool through the whole stack: HTTP app, token check, MCP handler, input validation, tool.
 * `routes` is the fake Outline. A route for `auth.info` is added when it is missing.
 */
export async function callTool(
  routes: Record<string, Route>,
  name: string,
  args: Record<string, unknown> = {},
  options: { token?: string; app?: { fetch: (request: Request) => Promise<Response> } } = {},
): Promise<ToolCallResult & { calls: RecordedCall[] }> {
  const { createApp } = await import("../src/app.js");
  const outline = fakeOutline({ "/api/auth.info": () => authInfo, ...routes });
  const app = options.app ?? createApp(testConfig, { fetch: outline.fetch });
  const response = await app.fetch(mcpRequest("tools/call", { name, arguments: args }, { token: options.token ?? "tok" }));
  const raw = response.status === 200 ? await readRpc(response) : await response.json().catch(() => undefined);
  const content: Array<{ type: string; text?: string }> = raw?.result?.content ?? [];
  return {
    text: content.map((block) => block.text ?? "").join("\n\n"),
    isError: raw?.result?.isError === true || raw?.error !== undefined,
    status: response.status,
    raw,
    calls: outline.calls.filter((call) => !call.url.endsWith("/api/auth.info")),
  };
}

/** Finds the definition of one tool in `tools/list`. */
export async function toolDefinition(name: string): Promise<any> {
  const { createApp } = await import("../src/app.js");
  const outline = fakeOutline({ "/api/auth.info": () => authInfo });
  const response = await createApp(testConfig, { fetch: outline.fetch }).fetch(mcpRequest("tools/list", {}, { token: "tok" }));
  const tools: Array<{ name: string }> = (await readRpc(response)).result.tools;
  return tools.find((tool) => tool.name === name);
}
