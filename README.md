# better-outline-mcp

A Model Context Protocol (MCP) server for [Outline](https://www.getoutline.com), with tools that are designed for Large Language Model (LLM) agents.

## How it works

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 400}}}%%
flowchart TB
    client["#nbsp;MCP client#nbsp;"] --> proxy["#nbsp;Reverse proxy#nbsp;"]
    proxy -- "/mcp and its OAuth metadata" --> server["#nbsp;better-outline-mcp#nbsp;"]
    proxy -- "all other paths" --> outline["#nbsp;Outline#nbsp;"]
    server -- "Outline API with the user's token" --> outline
```

- The server runs next to a self-hosted Outline instance and serves its `/mcp` path instead of the built-in Outline MCP server. Outline itself does not change.
- Outline stays the OAuth authorization server, so users sign in as before. This server checks each bearer token with the Outline API (`auth.info`) and uses the same token for all API calls, so each user keeps their own permissions. The server stores no credentials.

## Tools

Instead of full JSON objects and UUIDs, as the built-in Outline MCP server uses, the tools return compact plain text and show each document and collection with a short id in [brackets] (a URL or a UUID also works). Instead of raw API errors, they tell the agent what to do next.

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
| `upload_attachment` | Uploads a file from the disk of the agent, from a URL or from base64 data, and returns the markdown for it |
| `archive_or_trash_document` | Archives a document or moves it to the trash, with a dry run |
| `delete_collection` | Archives or deletes a collection, with a dry run that is on by default |

For more details, please refer to [docs/interface-changes.md](docs/interface-changes.md).

## Use it with your own Outline

See [docs/self-hosting.md](docs/self-hosting.md) for the requirements, the configuration, the setup with Docker Compose or Node.js, reverse proxy examples (cloudflared, nginx, Caddy), and troubleshooting.

## Report a problem

Open an [issue](https://github.com/torridfish/better-outline-mcp/issues/new/choose) and choose a template: "Bug report" when a tool does something wrong, "Tool feedback" when an agent finds a tool hard to use. Give the version, the tool input and the tool output. Do not paste access tokens or private document content.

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
