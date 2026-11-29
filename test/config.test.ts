import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses defaults and reduces URLs to their origin", () => {
    expect(loadConfig({ OUTLINE_PUBLIC_URL: "https://outline.example.com/some/path/" })).toEqual({
      publicUrl: "https://outline.example.com",
      internalUrl: "https://outline.example.com",
      mcpPath: "/mcp",
      legacyPath: "/mcp0",
      port: 8787,
    });
  });

  it("reads all variables", () => {
    expect(
      loadConfig({
        OUTLINE_PUBLIC_URL: "https://outline.example.com",
        OUTLINE_INTERNAL_URL: "http://outline:3000",
        MCP_PATH: "/mcp2",
        LEGACY_MCP_PATH: "",
        PORT: "9000",
      }),
    ).toEqual({
      publicUrl: "https://outline.example.com",
      internalUrl: "http://outline:3000",
      mcpPath: "/mcp2",
      legacyPath: "",
      port: 9000,
    });
  });

  it.each([
    [{}, /OUTLINE_PUBLIC_URL is required/],
    [{ OUTLINE_PUBLIC_URL: "outline.example.com" }, /must be an absolute URL/],
    [{ OUTLINE_PUBLIC_URL: "ftp://outline.example.com" }, /must use http or https/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", MCP_PATH: "mcp" }, /MCP_PATH must be one path segment/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", MCP_PATH: "/a/b" }, /MCP_PATH must be one path segment/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", MCP_PATH: "" }, /MCP_PATH must not be empty/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", MCP_PATH: "/x", LEGACY_MCP_PATH: "/x" }, /must be different/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", PORT: "0" }, /PORT must be an integer/],
    [{ OUTLINE_PUBLIC_URL: "https://o.example", PORT: "abc" }, /PORT must be an integer/],
  ])("rejects %j", (env, message) => {
    expect(() => loadConfig(env)).toThrow(message);
  });
});
