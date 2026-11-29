# Live tests

These tests call a real Outline instance. They are not part of `npm test`.

```bash
OUTLINE_PUBLIC_URL=https://outline.example.com OUTLINE_TOKEN=<token> npm run test:live
```

- `OUTLINE_TOKEN` is an Outline API key or an OAuth access token with the `read` and `write` scopes.
- Without both variables, all live tests are skipped.
- Optional: `OUTLINE_INTERNAL_URL`, a base URL that reaches Outline directly (for example `http://localhost:3000`). The test of the `/mcp0` proxy needs it, and is skipped without it, because at the public URL `/mcp` can already be a deployed copy of this server.
- Tests that write create their documents below one document named `better-outline-mcp live test` in the personal collection of the token owner, and move them to the trash when they finish.
- If you use Claude Code with the Outline MCP server, `node scripts/claude-token.mjs <mcp server url>` prints the stored access token.

## Tests that write

`test/live/edit-document.test.ts` and later tests of write tools create documents whose titles start with `better-outline-mcp live test:` in the personal collection of the token owner, and move them to the trash when they finish. Use `createTestDocument` in `test/live/outline-api.ts` for new tests of this kind.
