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

## Use it with your own Outline

### Requirements

- A self-hosted Outline instance. The tools were tested with Outline 1.13.0. An older version can lack API features that the tools use, for example the patch mode of `documents.update`.
- A reverse proxy in front of Outline that can send some paths to another service (for example cloudflared, nginx or Caddy).
- Docker, or Node.js 22 or later.

### How it fits in

```text
MCP client ──> reverse proxy ──┬─ /mcp, /mcp0, /.well-known/oauth-protected-resource/mcp(0) ──> better-outline-mcp ──> Outline API
                               └─ everything else ─────────────────────────────────────────────> Outline
```

- You do not change Outline. Outline stays the OAuth authorization server, so users sign in as they do for the built-in MCP server, and each user keeps their own permissions.
- `/mcp` is served by this server. The built-in Outline MCP server stays available at `/mcp0` through this server.
- MCP clients that already use the built-in server at `/mcp` keep their sign-in, and get the new tools after the switch.

### Step 1: Check the Outline settings

- Outline has a workspace setting that allows external MCP clients. It is on by default. It must be on, because Outline only lets MCP clients register and sign in when it is on. When an admin turns it off, this server refuses all calls with HTTP 403 and a message. (The built-in server answers 404 in this case.)
- The MCP guidance that the admins can write in the Outline settings is added to the instructions of this server, as the built-in server does.
- Do not set `OAUTH_DISABLE_DCR=true` in the Outline environment, unless all your MCP clients use a client that is registered in another way.
- `OUTLINE_PUBLIC_URL` of this server must be the same origin as the `URL` setting of Outline.

### Step 2: Start the server

**With Docker Compose, next to an Outline that runs with Docker Compose** (recommended):

1. Find the Docker network of the Outline project with `docker network ls` (for example `outline_default`).
2. Copy `deploy/.env.example` to `deploy/.env` and set:
   - `OUTLINE_PUBLIC_URL`: the public origin of Outline, for example `https://outline.example.com`.
   - `OUTLINE_INTERNAL_URL`: how this server reaches Outline in that network, usually `http://outline:3000` (the service name of Outline and its port).
   - `OUTLINE_NETWORK`: the network name from step 1.
3. Start it:

   ```bash
   docker compose -f deploy/compose.yml --env-file deploy/.env up -d --build
   ```

   The service is then reachable in that network as `http://better-outline-mcp:8787`.

**With Node.js** (for example when Outline does not run in Docker):

```bash
npm ci
npm run build
OUTLINE_PUBLIC_URL=https://outline.example.com OUTLINE_INTERNAL_URL=http://127.0.0.1:3000 PORT=8787 node dist/main.js
```

Run it with a process manager (for example systemd), and use `http://127.0.0.1:8787` as the target in step 3.

### Step 3: Route the paths in the reverse proxy

Send exactly these paths to this server, and keep the rule for Outline last:

- `/mcp`
- `/mcp0`
- `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-protected-resource/mcp0`

Do not send other paths, for example `/.well-known/oauth-authorization-server` or `/oauth/*`: Outline must answer them.

cloudflared (`config.yml`):

```yaml
ingress:
  - hostname: outline.example.com
    path: ^/(mcp0?|\.well-known/oauth-protected-resource/mcp0?)$
    service: http://better-outline-mcp:8787
  - hostname: outline.example.com
    service: http://outline:3000
  - service: http_status:404
```

nginx:

```nginx
location ~ ^/(mcp0?|\.well-known/oauth-protected-resource/mcp0?)$ {
    proxy_pass http://better-outline-mcp:8787;
    proxy_http_version 1.1;
    proxy_buffering off;
}

location / {
    proxy_pass http://outline:3000;
    # ... your existing Outline settings
}
```

Caddy:

```caddyfile
outline.example.com {
    @mcp path /mcp /mcp0 /.well-known/oauth-protected-resource/mcp /.well-known/oauth-protected-resource/mcp0
    handle @mcp {
        reverse_proxy better-outline-mcp:8787
    }
    handle {
        reverse_proxy outline:3000
    }
}
```

Restart or reload the reverse proxy after the change.

### Step 4: Check it

```bash
# Must return 401 with a WWW-Authenticate header that names .../oauth-protected-resource/mcp
curl -si -X POST https://outline.example.com/mcp -H 'content-type: application/json' -d '{}' | grep -i -E '^HTTP|www-authenticate'

# Must return the metadata with "resource": "https://outline.example.com/mcp"
curl -s https://outline.example.com/.well-known/oauth-protected-resource/mcp

# Outline itself must still work
curl -s -o /dev/null -w '%{http_code}\n' https://outline.example.com/
```

### Step 5: Connect an MCP client

Use any MCP client that supports the Streamable HTTP transport and OAuth sign-in. For example, Claude Code:

```bash
claude mcp add --transport http outline https://outline.example.com/mcp
# Optional: the built-in Outline MCP server
claude mcp add --transport http outline-builtin https://outline.example.com/mcp0
```

Then sign in when the client asks (in Claude Code, with `/mcp`).

A client without OAuth can send an Outline API key instead: `Authorization: Bearer <API key>`. The API key needs the scopes for the tools that you use (read, and write for changes).

### Update, roll back

- Update: `git pull`, then run the `docker compose ... up -d --build` command of step 2 again. `/mcp` is unavailable for a few seconds.
- Roll back: remove the rule of step 3 and reload the reverse proxy, then stop the server with `docker compose -f deploy/compose.yml --env-file deploy/.env down`. Clients then use the built-in Outline MCP server at `/mcp` again.

### Troubleshooting

| What you see | Cause and fix |
|---|---|
| Outline answers `/mcp` itself (for example 20 tools instead of 15) | The rule of step 3 does not match, or comes after the rule for Outline. |
| The client cannot sign in | The MCP setting of the workspace is off, `OAUTH_DISABLE_DCR` is set, or the reverse proxy sends `/.well-known/oauth-authorization-server` or `/oauth/*` to this server. |
| HTTP 502 "Outline could not check the access token" | `OUTLINE_INTERNAL_URL` does not reach Outline. Check it from the container or the host of this server. |
| HTTP 403 "Invalid Origin" | The client sends an `Origin` header of another site. A browser-based client must run on the Outline origin. |
| HTTP 403 "MCP access is turned off for this Outline workspace" | A workspace admin turned off external MCP clients in the Outline settings. A change of this setting, or of the MCP guidance, can take up to 60 seconds to apply. |
| `/mcp0` answers 404 | `LEGACY_MCP_PATH` is empty, or the rule of step 3 does not include `/mcp0`. |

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
