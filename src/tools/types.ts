import type { McpServer } from "@modelcontextprotocol/server";
import type { AuthUser } from "../auth.js";
import type { OutlineClient } from "../outline/client.js";
import type { Workspace } from "../outline/workspace.js";

/** What every tool can use. Built once per MCP request, for one user. */
export interface ToolContext {
  client: OutlineClient;
  /** Collection and tree lookups, remembered for the time of this request. */
  workspace: Workspace;
  user: AuthUser;
  /** Public origin of the Outline instance, without a trailing slash. */
  publicUrl: string;
}

export type ToolRegistrar = (server: McpServer, context: ToolContext) => void;
