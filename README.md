# better-outline-mcp

A Model Context Protocol (MCP) server for [Outline](https://www.getoutline.com), with tools that are designed for Large Language Model (LLM) agents.

Status: all 15 tools are implemented and tested against Outline 1.13.0.

## How it works

- The server runs next to a self-hosted Outline instance and replaces the `/mcp` path of that instance.
- Authentication does not change. Outline stays the OAuth authorization server. This server checks each bearer token with the Outline API (`auth.info`) and uses the same token for all API calls, so each user keeps their own permissions. The server stores no credentials.
- The MCP server that is built into Outline stays available on a second path (default `/mcp0`).

## Tools

Output is compact plain text. Documents and collections are shown with a short id in [brackets], and each tool also accepts a URL or a UUID. Error messages tell the agent what to do next.

| Tool | What it does |
|---|---|
| `search_documents` | Searches documents by text or title, with filters for collection, parent, status, author, editor, date and links |
| `browse_collections` | Lists the collections, or shows the tree of documents below a collection or a document |
| `read_document` | Reads a document as markdown, or one section of it, with optional images |
| `list_comments` | Lists the comment threads of a document |
| `read_history` | Lists the revisions of a document, or shows what changed since a revision as a diff |
| `list_templates` | Lists the templates, and shows one template as markdown |
| `list_users` | Finds users by name or role, for mentions |
| `edit_document` | Replaces text, appends or prepends, or changes the title, with a revision check |
| `create_document` | Creates a document, optionally with child documents, as a draft or published |
| `organize_document` | Moves, publishes, unpublishes, duplicates or restores a document |
| `write_comment` | Adds, replies to, edits, resolves or unresolves a comment |
| `manage_collection` | Creates a collection, or changes its name, description, access, icon or color |
| `upload_attachment` | Uploads a file from a URL or from base64 data, and returns the markdown for it |
| `archive_or_trash_document` | Archives a document or moves it to the trash, with a dry run |
| `delete_collection` | Archives or deletes a collection, with a dry run that is on by default |

No tool deletes a document permanently.

For the differences from the MCP server that is built into Outline (the tool mapping, the design rules, the Outline behaviors that the tools handle, and the tests), see [docs/interface-changes.md](docs/interface-changes.md).

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `OUTLINE_PUBLIC_URL` | yes | | Public origin of the Outline instance |
| `OUTLINE_INTERNAL_URL` | no | `OUTLINE_PUBLIC_URL` | Base URL that this server uses to call Outline |
| `MCP_PATH` | no | `/mcp` | Path of this server |
| `LEGACY_MCP_PATH` | no | `/mcp0` | Path that proxies to the built-in Outline MCP server. An empty value disables the proxy |
| `PORT` | no | `8787` | Listen port |
| `MAX_BODY_BYTES` | no | `16777216` | Largest request body that the server reads |

## Deployment with Docker Compose

The server runs as its own Compose project and joins the Docker network of the Outline project.

1. Copy `deploy/.env.example` to `deploy/.env` and set `OUTLINE_PUBLIC_URL`, `OUTLINE_INTERNAL_URL` and `OUTLINE_NETWORK`.
2. Start the server:

   ```bash
   docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
   ```

3. In the reverse proxy, send these paths to `http://better-outline-mcp:8787`, before the rule for Outline:
   - `/mcp`
   - `/mcp0`
   - `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource/mcp0`

   Example for cloudflared:

   ```yaml
   ingress:
     - hostname: outline.example.com
       path: ^/(mcp0?|\.well-known/oauth-protected-resource/mcp0?)$
       service: http://better-outline-mcp:8787
     - hostname: outline.example.com
       service: http://outline:3000
   ```

4. Check the server: a request to `/mcp` without a token must return HTTP 401 with a `WWW-Authenticate` header.

To roll back, remove the proxy rule and stop the server with `docker compose -f deploy/compose.yml down`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Live tests call a real Outline instance. See [test/live/README.md](test/live/README.md).

## License

MIT
