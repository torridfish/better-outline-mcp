import type { CallToolResult } from "@modelcontextprotocol/server";
import { OutlineApiError } from "../outline/client.js";
import { InvalidReferenceError } from "../outline/ids.js";

/** An error that the calling model can correct. The message says what to do next. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export function ok(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

/** Converts an error into a tool result that states the cause and, where known, the next step. */
export function fail(error: unknown): CallToolResult {
  return { content: [{ type: "text", text: describeError(error) }], isError: true };
}

export function describeError(error: unknown): string {
  if (error instanceof ToolInputError || error instanceof InvalidReferenceError) {
    return error.message;
  }
  if (error instanceof OutlineApiError) {
    switch (error.status) {
      case 401:
        return "Outline rejected the access token. The user must sign in to the MCP server again.";
      case 403:
        return `Outline refused this operation (${error.message}). The user does not have the permission, or the access token does not have the "write" scope.`;
      case 404:
        return `Outline did not find the resource (${error.endpoint}). Check the id. Use search_documents or browse_collections to get a current id.`;
      case 409:
        return `Conflict: ${error.message}`;
      case 429:
        return "Outline rate limit reached. Wait one minute, then try again with fewer calls.";
      default:
        return `Outline API error on ${error.endpoint} (HTTP ${error.status}, ${error.code}): ${error.message}`;
    }
  }
  if (error instanceof Error) {
    return `Internal error: ${error.message}`;
  }
  return `Internal error: ${String(error)}`;
}

/** Wraps a tool handler so that a thrown error becomes an `isError` result. */
export function guarded<Args>(handler: (args: Args) => Promise<CallToolResult>): (args: Args) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      return fail(error);
    }
  };
}
