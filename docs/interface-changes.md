# Changes from the built-in Outline MCP server

This document compares the tools of better-outline-mcp with the MCP server that is built into Outline 1.13.0. It also lists the Outline behaviors that the tools handle, and how the tools were tested.

## Why a new interface

The built-in server maps one tool to one REST endpoint. For a Large Language Model (LLM) agent, this causes these problems:

- Results are JSON objects with all fields, so a list of documents uses many tokens and hides the important fields.
- Documents are identified by UUID. The agent must copy long ids between calls.
- An agent needs several calls for one task, for example to see where a document is in the tree.
- `update_document` replaces the whole document by default. There is no revision check, so the agent can overwrite a change that another user made after the agent read the document.
- Error messages are the raw API errors. They do not tell the agent what to do next.
- A destructive call acts at once. There is no dry run.

## Design rules

All 15 tools follow these rules:

- **Plain text output.** Each result is compact text, without `structuredContent`. Long results have a size budget (about 10,000 tokens, counted so that Chinese and Japanese text gets the same budget as English).
- **Short ids.** Documents and collections are shown as a short id in brackets, for example `[mKdTAojAQw]`. Each tool also accepts a URL or a UUID.
- **Tools by task, not by endpoint.** For example, `organize_document` moves, publishes, unpublishes, duplicates and restores.
- **Errors that tell the next step.** For example, `write_comment` on an archived document answers: "`[id] title` is archived, and Outline does not allow comments on it. Restore it first with organize_document."
- **Safe changes.** `edit_document` needs the revision that the agent read. Destructive tools have a dry run. No tool deletes a document permanently, and no tool deletes a comment.
- **Correct MCP annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every tool.

## Tool mapping

The built-in server has 20 tools. better-outline-mcp has 15.

| Built-in tool | better-outline-mcp tool | What changed |
|---|---|---|
| `list_documents` (search) | `search_documents` | Full-text search or filters (collection, subtree, status, creator, editor, update time, backlinks). Each result shows its location in the tree and its revision. |
| `list_collections`, `list_collection_documents` | `browse_collections` | One tool for the collection list and the document tree. The tree is an indented list. Documents without text are marked `(empty)`. A small tree shows all levels in one call. |
| `fetch` (document) | `read_document` | Reads all of a document, one section by heading, or a range of lines. An outline view shows the headings with line numbers. Can return the images of the lines that it reads. |
| `fetch` (attachment) | `read_document` with `include_images` | Images are returned as image content, not as a signed URL. |
| `get_document_changes` | `read_history` | Lists revisions, or shows a unified diff since a revision. `since: "my_last_edit"` shows what others changed after the user's last edit. |
| `list_comments` | `list_comments` | Threads with their replies, the resolved state, and the text that an inline comment is attached to. |
| `list_templates`, `fetch` (template) | `list_templates` | Lists templates, or shows one template as markdown. |
| `list_users` | `list_users` | Shows the id and the exact name for an `@[Name]` mention. Marks the calling user. |
| `update_document` | `edit_document` | Exact text replacements (`edits`, with `replace_all`), append, prepend, full replacement, or a new title. Needs `expected_revision`. Returns the diff of the saved change. |
| `create_document` | `create_document` | Can create child documents (3 levels) in the same call. Accepts `"personal"`, a collection URL, or a parent document. |
| `move_document`, `restore_document`, publish in `update_document` | `organize_document` | Actions: move, publish, unpublish, duplicate, restore. |
| `create_comment`, `update_comment` | `write_comment` | Actions: add, reply, edit, resolve, unresolve. A comment can be attached to an exact text in the document. |
| `create_collection`, `update_collection` | `manage_collection` | Actions: create, update. Access is `read_write`, `read` or `private`. |
| `create_attachment` | `upload_attachment` | Uploads from a URL or from base64 data, and returns the markdown to add with `edit_document`. |
| `delete_document` | `archive_or_trash_document` | Archive or trash, with a dry run that shows the documents below and the documents that link to it. Never deletes permanently. |
| `delete_collection` | `delete_collection` | The dry run is on by default and counts the affected documents. The agent must call again with `dry_run: false` after the user agrees. |
| `delete_comment` | (none) | Not provided. Outline only marks a deleted comment as deleted in its database, but it has no API endpoint and no user interface to restore it, so a user cannot undo the deletion. Delete comments in Outline. |

The built-in `outline://icons` resource is not provided. The `icon` parameter of `manage_collection` names some valid icons and recommends an emoji.

## Outline behaviors that the tools handle

The tools were tested against a real Outline 1.13.0 instance. These behaviors of Outline are handled in the tools, or stated in their output:

- **Patch edits.** Outline replaces only the first match of a patch, and it saves some markdown in its own form (for example `*` for bullets). `edit_document` finds each occurrence in the saved text, makes each patch unique with context, and stops when Outline saves a replacement unchanged.
- **Append and prepend.** Outline joins appended text with the last paragraph unless the text starts with a blank line. The tools add the blank line.
- **Drafts.** Outline ignores a new collection for a draft that already has one, so `organize_document` moves a draft before it publishes it.
- **Move positions.** Outline counts the position before it removes the document from its old place. `organize_document` corrects the position within the same parent.
- **Trash.** A restore of a trashed document does not restore the documents below it. The trash result lists them in the order to restore. Outline deletes trashed documents permanently after 30 days, and the tools say so.
- **Archive.** Archiving a document also archives the drafts below it. Moving a document to the trash leaves the drafts below it as drafts.
- **Drafts of other users.** Outline shows each user only their own drafts. The dry run of `delete_collection` says that drafts of other users are not counted but are affected.
- **Uploads from a URL.** When Outline cannot download a URL, it creates an empty attachment and reports success. `upload_attachment` reports an error and deletes the empty attachment.

## Authentication and routing

- The server replaces the `/mcp` path of the Outline instance. Outline stays the OAuth authorization server, so the sign-in does not change.
- Each request carries the user's Outline token. The server checks it with `auth.info` and uses it for all API calls, so each user keeps their own permissions. The server stores no credentials.
- The built-in server stays available at `/mcp0` through a proxy in this server.
- The workspace setting that turns off external MCP clients applies to this server too. The built-in server answers 404 in this case; this server answers 403 with a message, so that a client does not report a missing endpoint.
- The MCP guidance of the workspace admins is added to the server instructions, as the built-in server does.

## Testing

- **Unit tests:** 824 tests with a fake Outline (`npm test`).
- **Live tests:** tests against a real Outline instance (`npm run test:live`). Tests that write use only documents titled `better-outline-mcp live test: ...` in the personal collection, and move them to the trash.
- **Reviews:** each tool was reviewed by a second model (Gemini 4 Neon, then GLM-5.3-Flash) before the next tool was written. The findings were fixed and checked again.
- **Agent trials:** an agent that had no instructions about the tools summarized a workspace of 80 documents. The results changed the tools:

| Trial | Model | Calls | Change that followed |
|---|---|---|---|
| 1 | Claude | 16 (7 to find empty pages) | Mark empty documents in the tree |
| 2 | Claude | 17 (0 to find empty pages) | Show link labels in headings, accept shortened section names |
| 3 | GLM-5.3-Flash | 20 (19 to open tree branches) | Show all levels of a small tree, and point to the overview |
| 4 | GLM-5.3-Flash | 5 | (none) |
