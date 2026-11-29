# Live tests

These tests call a real Outline instance. They are not part of `npm test`.

```bash
OUTLINE_PUBLIC_URL=https://outline.example.com OUTLINE_TOKEN=<token> npm run test:live
```

- `OUTLINE_TOKEN` is an Outline API key or an OAuth access token with the `read` and `write` scopes.
- Without both variables, all live tests are skipped.

## Try one tool

`scripts/try-tool.ts` calls one tool against the same Outline instance and prints the text that a model gets, with its length:

```bash
OUTLINE_PUBLIC_URL=https://outline.example.com OUTLINE_TOKEN=<token> npx tsx scripts/try-tool.ts browse_collections '{"depth": 2}'
```

## Tests that write

The live tests of write tools create documents whose titles start with `better-outline-mcp live test:` in the personal collection of the token owner, and move them to the trash when they finish. Use `createTestDocument` in `test/live/outline-api.ts` for new tests of this kind.
