import { createApp } from "../../src/app.js";
import { readRpc } from "../helpers.js";
import { liveConfig, liveToken } from "./env.js";

let app: ReturnType<typeof createApp> | undefined;

/** Calls one tool of this server against the real Outline. */
export async function liveTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }> {
  app ??= createApp(liveConfig());
  const response = await app.fetch(
    new Request(`${liveConfig().publicUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${liveToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  if (response.status !== 200) {
    throw new Error(`MCP call failed with HTTP ${response.status}: ${await response.text()}`);
  }
  const message = await readRpc(response);
  if (message.error) {
    throw new Error(`MCP error: ${JSON.stringify(message.error)}`);
  }
  const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = message.result.content ?? [];
  return {
    text: content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("\n\n"),
    isError: message.result.isError === true,
    content,
  };
}

/** The ids in [brackets] at the start of result lines. */
export function resultIds(text: string): string[] {
  return [...text.matchAll(/^\[([A-Za-z0-9-]+)\]/gm)].map((match) => match[1]!);
}
