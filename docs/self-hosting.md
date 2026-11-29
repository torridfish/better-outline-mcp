# Use better-outline-mcp with your own Outline

## Requirements

- A self-hosted Outline instance, version 1.13.0. (I only tested with Outline 1.13.0.)
- A reverse proxy in front of Outline that can send some paths to another service (for example cloudflared, nginx or Caddy).
- Docker, or Node.js 22 or later.

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `OUTLINE_PUBLIC_URL` | yes | | Public origin of the Outline instance |
| `OUTLINE_INTERNAL_URL` | no | `OUTLINE_PUBLIC_URL` | Base URL that this server uses to call Outline |
| `MCP_PATH` | no | `/mcp` | Path of this server |
| `PORT` | no | `8787` | Listen port |
| `MAX_BODY_BYTES` | no | `16777216` | Largest request body that the server reads |

## Step 1: Check the Outline settings

- Outline has a workspace setting that allows external MCP clients. It is on by default. It must be on, because Outline only lets MCP clients register and sign in when it is on. When an admin turns it off, this server refuses all calls with HTTP 403 and a message. (The built-in server answers 404 in this case.)
- The MCP guidance that the admins can write in the Outline settings is added to the instructions of this server, as the built-in server does.
- Do not set `OAUTH_DISABLE_DCR=true` in the Outline environment, unless all your MCP clients use a client that is registered in another way.
- `OUTLINE_PUBLIC_URL` of this server must be the same origin as the `URL` setting of Outline.

## Step 2: Start the server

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

## Step 3: Route the paths in the reverse proxy

Send exactly these paths to this server, and keep the rule for Outline last:

- `/mcp`
- `/.well-known/oauth-protected-resource/mcp`

Do not send other paths, for example `/.well-known/oauth-authorization-server` or `/oauth/*`: Outline must answer them.

cloudflared (`config.yml`):

```yaml
ingress:
  - hostname: outline.example.com
    path: ^/(mcp|\.well-known/oauth-protected-resource/mcp)$
    service: http://better-outline-mcp:8787
  - hostname: outline.example.com
    service: http://outline:3000
  - service: http_status:404
```

nginx:

```nginx
location ~ ^/(mcp|\.well-known/oauth-protected-resource/mcp)$ {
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
    @mcp path /mcp /.well-known/oauth-protected-resource/mcp
    handle @mcp {
        reverse_proxy better-outline-mcp:8787
    }
    handle {
        reverse_proxy outline:3000
    }
}
```

Restart or reload the reverse proxy after the change.

## Step 4: Check it

```bash
# Must return 401 with a WWW-Authenticate header that names .../oauth-protected-resource/mcp
curl -si -X POST https://outline.example.com/mcp -H 'content-type: application/json' -d '{}' | grep -i -E '^HTTP|www-authenticate'

# Must return the metadata with "resource": "https://outline.example.com/mcp"
curl -s https://outline.example.com/.well-known/oauth-protected-resource/mcp

# Outline itself must still work
curl -s -o /dev/null -w '%{http_code}\n' https://outline.example.com/
```

## Step 5: Connect an MCP client

Use any MCP client that supports the Streamable HTTP transport and OAuth sign-in. For example, Claude Code:

```bash
claude mcp add --transport http outline https://outline.example.com/mcp
```

Then sign in when the client asks (in Claude Code, with `/mcp`).

A client without OAuth can send an Outline API key instead: `Authorization: Bearer <API key>`. The API key needs the scopes for the tools that you use (read, and write for changes).

## Update, roll back

- Update: `git pull`, then run the `docker compose ... up -d --build` command of step 2 again. `/mcp` is unavailable for a few seconds.
- Roll back: remove the rule of step 3 and reload the reverse proxy, then stop the server with `docker compose -f deploy/compose.yml --env-file deploy/.env down`. Clients then use the built-in Outline MCP server at `/mcp` again.

## Troubleshooting

| What you see | Cause and fix |
|---|---|
| Outline answers `/mcp` itself (for example 20 tools instead of 15) | The rule of step 3 does not match, or comes after the rule for Outline. |
| The client cannot sign in | The MCP setting of the workspace is off, `OAUTH_DISABLE_DCR` is set, or the reverse proxy sends `/.well-known/oauth-authorization-server` or `/oauth/*` to this server. |
| HTTP 502 "Outline could not check the access token" | `OUTLINE_INTERNAL_URL` does not reach Outline. Check it from the container or the host of this server. |
| HTTP 403 "Invalid Origin" | The client sends an `Origin` header of another site. A browser-based client must run on the Outline origin. |
| HTTP 403 "MCP access is turned off for this Outline workspace" | A workspace admin turned off external MCP clients in the Outline settings. A change of this setting, or of the MCP guidance, can take up to 60 seconds to apply. |
