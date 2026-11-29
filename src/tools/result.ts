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

/** Endpoints that only read. An access token with the "read" scope is enough for them. */
const READ_ENDPOINT = /\.(info|list|search|search_titles|documents|deleted|drafts|archived|redirect|export)$/;

/** Which tool gives current ids for the resource of an endpoint. */
function notFoundHint(endpoint: string): string {
  const [resource] = endpoint.split(".");
  switch (resource) {
    case "collections":
      return "Use browse_collections to get a current id.";
    case "templates":
      return "Use list_templates to get a current id.";
    case "comments":
      return "Use list_comments to get a current id.";
    case "revisions":
      return "Use read_history to get a current id.";
    case "users":
      return "Use list_users to get a current id.";
    default:
      return "Use search_documents or browse_collections to get a current id.";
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
      case 403: {
        // Outline also answers 403 for a resource that does not exist or is in the trash, when it checks the permission first.
        const causes =
          error.endpoint === "collections.create"
            ? "the user may not create collections (a workspace admin can allow it for members)"
            : error.endpoint === "collections.update"
              ? "only a workspace admin or a manager of the collection can change it"
              : "the user has no permission for it, or it does not exist, or it is in the trash";
        const scope = READ_ENDPOINT.test(error.endpoint) ? "" : ' For a change, the access token also needs the "write" scope.';
        return `Outline refused access (${error.endpoint}: ${error.message}). Possible causes: ${causes}.${scope}`;
      }
      case 404:
        return `Outline did not find the resource (${error.endpoint}). Check the id. ${notFoundHint(error.endpoint)}`;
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
