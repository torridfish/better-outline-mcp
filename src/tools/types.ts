import type { McpServer } from "@modelcontextprotocol/server";
import type { AuthUser } from "../auth.js";
import type { OutlineClient } from "../outline/client.js";

/** What every tool can use. Built once per MCP request, for one user. */
export interface ToolContext {
  client: OutlineClient;
  user: AuthUser;
  /** Public origin of the Outline instance, without a trailing slash. */
  publicUrl: string;
}

export type ToolRegistrar = (server: McpServer, context: ToolContext) => void;
